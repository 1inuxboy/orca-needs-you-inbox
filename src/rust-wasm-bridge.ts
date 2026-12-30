import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

declare module 'node:fs' {
  export function readFileSync(path: string | URL): NodeBuffer
}

export type JsonlScanFormat = 'antigravity' | 'claude' | 'codex'

export type ScanJsonlChunkOptions = {
  /**
   * When false (default, for incremental byte-offset tailing `[offset, newSize)`),
   * trailing bytes after the last `\n` are left unconsumed (`trailingPartialBytes > 0`)
   * so partial lines or split multi-byte UTF-8 sequences are parsed on the next read.
   * When true, any trailing bytes after the last `\n` are flushed as a complete line.
   */
  flushTrailingLine?: boolean
  /**
   * Optional monotonic `total_tokens` watermark carried across incremental Codex chunks.
   * Defaults to `-1`.
   */
  codexLastTotalTokens?: number
  /**
   * Optional inherited Codex model carried from a prior incremental chunk.
   */
  codexInitialModel?: string | null
}

export type ScannedTokenUsageRecord = {
  kind: 'step'
  /** Start byte offset of the line inside the scanned chunk */
  lineStartOffset: number
  /** End byte offset of the line (excluding CR/LF) inside the scanned chunk */
  lineEndOffset: number
  /** Optional deduplication key (`step:<n>` for Antigravity, `id:<msgId>` for Claude), or null */
  dedupKey: string | null
  /** Optional Codex cumulative `total_token_usage.total_tokens` watermark, or null */
  cumulativeTotalTokens: number | null
  timestampMs: number | null
  uncachedInputTokens: number
  cacheWriteInputTokens: number
  cacheReadInputTokens: number
  totalOutputTokens: number
  thinkingTokens: number | null
  visibleOutputTokens: number | null
  totalInputTokens: number
  logModel: string | null
}

export type ScannedSessionMetaRecord = {
  kind: 'session_meta'
  lineStartOffset: number
  lineEndOffset: number
  sessionMetaId: string | null
  logModel: string | null
}

export type ScannedJsonlRecord = ScannedTokenUsageRecord | ScannedSessionMetaRecord

export type ScanJsonlChunkResult = {
  records: ScannedJsonlRecord[]
  /** Complete bytes consumed up to and including the last `\n` (`chunkByteLength - trailingPartialBytes`) */
  consumedBytes: number
  /** Unconsumed trailing partial-line bytes after the last `\n` */
  trailingPartialBytes: number
  /** Number of complete lines scanned inside `[0, consumedBytes)` */
  scannedLineCount: number
  /** Updated Codex monotonic `total_tokens` watermark after scanning this chunk */
  nextCodexLastTotalTokens: number
  /** Engine that executed the scan */
  engine: 'wasm' | 'js-fallback'
}

export type FastTokenStep = {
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

export type ParsedJsonlTranscriptResult = {
  steps: FastTokenStep[]
  logModel: string | null
  sessionMetaId: string | null
  engine: 'wasm' | 'js-fallback'
}

export const DEFAULT_REDACT_MAX_CHARS = 120

type RustCoreWasmExports = {
  memory: WebAssembly.Memory
  alloc(size: number): number
  dealloc(ptr: number, size: number): void
  get_result_ptr(): number
  get_result_len(): number
  hash_snapshot_fnv1a64(ptr: number, len: number): bigint
  redact_sensitive_text(
    textPtr: number,
    textLen: number,
    homePtr: number,
    homeLen: number,
    maxChars: number
  ): number
  scan_jsonl_chunk(
    ptr: number,
    len: number,
    format: number,
    flushTrailing: number,
    initialCodexLastTotal: number
  ): number
}

const FORMAT_CODE_MAP: Record<JsonlScanFormat, number> = {
  antigravity: 0,
  claude: 1,
  codex: 2
}

const RECORD_KIND_STEP = 1
const RECORD_KIND_SESSION_META = 2
const RECORD_KIND_FALLBACK_LINE = 3

const FLAG_HAS_TIMESTAMP_MS = 1 << 0
const FLAG_HAS_THINKING_TOKENS = 1 << 1
const FLAG_HAS_VISIBLE_OUTPUT_TOKENS = 1 << 2
const FLAG_HAS_CUMULATIVE_TOTAL_TOKENS = 1 << 3
const FLAG_HAS_RAW_TIMESTAMP_STR = 1 << 4

const HEADER_BYTES = 24
const RECORD_BYTES = 112

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n
const FNV_PRIME_64 = 0x00000100000001b3n
const FNV_MASK_64 = 0xffffffffffffffffn

const MAX_RETAINED_SCRATCH_BYTES = 8 * 1024 * 1024
const INITIAL_SCRATCH_BYTES = 64 * 1024
const MAX_CACHED_HOME_BYTES = 1024

const SENSITIVE_OBJECT_KEY_RE =
  /^[A-Za-z0-9_.-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret|authorization|auth)$/i

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8')

export interface RustWasmEngine {
  readonly isWasmLoaded: boolean
  readonly loadError: string | null
  readonly wasmByteLength: number
  hashSnapshotFnv1a64(input: string | Uint8Array): string
  hashSnapshotFnv1a64BigInt(input: string | Uint8Array): bigint
  redactSensitiveText(rawInput: string, homeDirOverride?: string, maxChars?: number): string
  redactSensitiveValue(rawInput: unknown, homeDirOverride?: string, maxChars?: number): string
  scanJsonlChunk(
    chunk: Uint8Array | string,
    format: JsonlScanFormat,
    options?: ScanJsonlChunkOptions
  ): ScanJsonlChunkResult
  parseJsonlTranscriptFast(
    content: Uint8Array | string,
    format: JsonlScanFormat
  ): ParsedJsonlTranscriptResult
}

function toUtf8Bytes(input: string | Uint8Array): Uint8Array {
  return typeof input === 'string' ? Buffer.from(input, 'utf8') : input
}

/**
 * Replaces unpaired UTF-16 high/low surrogates with `U+FFFD` (`\uFFFD`) while preserving
 * valid surrogate pairs, guaranteeing well-formed UTF-16 parity between JS and UTF-8 WASM.
 */
function normalizeWellFormedUtf16(input: string): string {
  let hasLone = false
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
      } else {
        hasLone = true
        break
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      hasLone = true
      break
    }
  }
  if (!hasLone) {
    return input
  }
  let out = ''
  let last = 0
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
      } else {
        out += `${input.slice(last, i)}\ufffd`
        last = i + 1
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += `${input.slice(last, i)}\ufffd`
      last = i + 1
    }
  }
  return out + input.slice(last)
}

/**
 *Truncates to `<= maxChars` UTF-16 code units without splitting an emoji/astral surrogate pair.
 */
function truncateUtf16Safe(cleaned: string, maxChars: number): string {
  if (maxChars <= 0 || cleaned.length <= maxChars) {
    return cleaned
  }
  if (maxChars <= 3) {
    return '.'.repeat(maxChars)
  }
  let keep = maxChars - 3
  const lastCode = cleaned.charCodeAt(keep - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    const nextCode = cleaned.charCodeAt(keep)
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      keep -= 1
    }
  }
  return `${cleaned.slice(0, keep)}...`
}

function isSensitiveObjectKey(key: string): boolean {
  const trimmed = key.trim()
  return trimmed.length >= 3 && SENSITIVE_OBJECT_KEY_RE.test(trimmed)
}

function redactStructuredValueRecursive(
  value: unknown,
  seen: WeakSet<object>,
  redactStringLeaf: (s: string) => string
): unknown {
  if (value === null || value === undefined) {
    return value
  }
  if (typeof value === 'string') {
    return value ? redactStringLeaf(value) : value
  }
  if (typeof value === 'bigint') {
    return value.toString()
  }
  if (typeof value !== 'object') {
    return value
  }
  if (value instanceof Date || value instanceof RegExp || value instanceof Error) {
    return redactStringLeaf(String(value))
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return '[Binary]'
  }
  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactStructuredValueRecursive(item, seen, redactStringLeaf))
    }
    if (value instanceof Map) {
      const mapped: Record<string, unknown> = {}
      for (const [k, v] of value.entries()) {
        const keyStr = String(k)
        mapped[keyStr] = isSensitiveObjectKey(keyStr)
          ? '[REDACTED]'
          : redactStructuredValueRecursive(v, seen, redactStringLeaf)
      }
      return mapped
    }
    if (value instanceof Set) {
      return Array.from(value, (item) =>
        redactStructuredValueRecursive(item, seen, redactStringLeaf)
      )
    }

    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveObjectKey(k)
        ? '[REDACTED]'
        : redactStructuredValueRecursive(v, seen, redactStringLeaf)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function stringifyUnknownForRedaction(
  rawInput: unknown,
  redactStringLeaf: (s: string) => string
): string {
  if (typeof rawInput === 'string') {
    return rawInput
  }
  if (rawInput === null || rawInput === undefined) {
    return ''
  }
  try {
    const sanitizedStruct =
      typeof rawInput === 'object'
        ? redactStructuredValueRecursive(rawInput, new WeakSet<object>(), redactStringLeaf)
        : rawInput
    return JSON.stringify(sanitizedStruct) ?? ''
  } catch {
    return String(rawInput)
  }
}

function resolveCandidateWasmPaths(): string[] {
  const candidates: string[] = []
  try {
    // Authoritative module-relative path (immune to arbitrary process.cwd() changes)
    const directUrlPath = fileURLToPath(new URL('./needs_you_core.wasm', import.meta.url))
    candidates.push(directUrlPath)

    // Bounded bundle fallback ONLY if executing from inside `<pluginRoot>/.orca/...`
    const selfFile = fileURLToPath(import.meta.url)
    const normalizedSelf = path.normalize(selfFile)
    const orcaMarker = `${path.sep}.orca${path.sep}`
    const markerIdx = normalizedSelf.lastIndexOf(orcaMarker)
    if (markerIdx > 0) {
      const pluginRoot = normalizedSelf.slice(0, markerIdx)
      candidates.push(path.join(pluginRoot, 'src', 'needs_you_core.wasm'))
    }
  } catch {
    // ignore URL resolution error in synthetic environments
  }
  return Array.from(new Set(candidates))
}

function loadDefaultWasmBytes(): { bytes: Uint8Array | null; error: string | null } {
  const errors: string[] = []
  for (const candidate of resolveCandidateWasmPaths()) {
    try {
      const buf = fs.readFileSync(candidate)
      if (buf && buf.byteLength >= 8) {
        return { bytes: buf, error: null }
      }
    } catch (err) {
      errors.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return {
    bytes: null,
    error: errors.length > 0 ? errors.join(' | ') : 'needs_you_core.wasm not found'
  }
}

function instantiateRustCore(wasmBytes: Uint8Array): RustCoreWasmExports {
  const mod = new WebAssembly.Module(wasmBytes as BufferSource)
  const instance = new WebAssembly.Instance(mod, {})
  const exportsObj = instance.exports as unknown as RustCoreWasmExports
  if (
    !exportsObj ||
    !(exportsObj.memory instanceof WebAssembly.Memory) ||
    typeof exportsObj.alloc !== 'function' ||
    typeof exportsObj.dealloc !== 'function' ||
    typeof exportsObj.scan_jsonl_chunk !== 'function' ||
    typeof exportsObj.redact_sensitive_text !== 'function' ||
    typeof exportsObj.hash_snapshot_fnv1a64 !== 'function'
  ) {
    throw new Error('Invalid needs_you_core.wasm export table')
  }
  return exportsObj
}

// ============================================================================
// Pure-TS Automatic Fallback Implementations (100% behavioral parity)
// ============================================================================

export function hashSnapshotFnv1a64BigIntJsFallback(input: string | Uint8Array): bigint {
  const bytes = toUtf8Bytes(input)
  let hash = FNV_OFFSET_BASIS_64
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i])
    hash = (hash * FNV_PRIME_64) & FNV_MASK_64
  }
  return hash
}

export function hashSnapshotFnv1a64JsFallback(input: string | Uint8Array): string {
  return hashSnapshotFnv1a64BigIntJsFallback(input).toString(16).padStart(16, '0')
}

function scanQuotedSecretEndJs(s: string, start: number): number {
  if (start >= s.length) return -1
  const first = s[start]
  if (first === '"' || first === "'") {
    let p = start + 1
    while (p < s.length) {
      const c = s[p]
      if (c === '\\') {
        p = Math.min(s.length, p + 2)
      } else if (c === first) {
        return p + 1
      } else {
        p++
      }
    }
    return s.length
  }
  if (first === '\\' && start + 1 < s.length && (s[start + 1] === '"' || s[start + 1] === "'")) {
    const q = s[start + 1]
    let p = start + 2
    while (p < s.length) {
      if (s[p] === '\\') {
        let bs = 0
        while (p + bs < s.length && s[p + bs] === '\\') bs++
        if (p + bs < s.length && s[p + bs] === q) {
          if (bs % 4 === 1) {
            return p + bs + 1
          }
          p += bs + 1
          continue
        }
        p += bs
        continue
      }
      if (s[p] === q) {
        return p
      }
      p++
    }
    return s.length
  }
  return -1
}

function scanBalancedJsonContainerEndJs(s: string, start: number): number {
  if (start >= s.length || (s[start] !== '{' && s[start] !== '[')) {
    return -1
  }
  let depth = 0
  let p = start
  while (p < s.length) {
    const c = s[p]
    if (c === '"' || c === "'") {
      const qEnd = scanQuotedSecretEndJs(s, p)
      p = qEnd > p ? qEnd : s.length
      continue
    }
    if (c === '{' || c === '[') {
      depth++
    } else if (c === '}' || c === ']') {
      depth = Math.max(0, depth - 1)
      if (depth === 0) {
        return p + 1
      }
    }
    p++
  }
  return s.length
}

function isIdentKeyCharJs(ch: string, allowDot: boolean): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 45 || // -
    (allowDot && code === 46)
  )
}

function isWordCharJs(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function isWordBoundaryJs(s: string, pos: number): boolean {
  const left = pos > 0 && isWordCharJs(s[pos - 1])
  const right = pos < s.length && isWordCharJs(s[pos])
  return left !== right
}

function isUnquotedSecretDelimJs(
  ch: string,
  stopOnParen: boolean,
  stopOnBrace: boolean
): boolean {
  return (
    ch === ' ' ||
    ch === '"' ||
    ch === "'" ||
    ch === ';' ||
    ch === ',' ||
    ch === '&' ||
    (stopOnParen && ch === ')') ||
    (stopOnBrace && ch === '}')
  )
}

function isInsideDoubleQuotedLiteralJs(s: string, pos: number): boolean {
  const limit = Math.min(pos, s.length)
  if (s.indexOf('"') < 0 || s.indexOf('"') >= limit) {
    return false
  }
  let inQuotes = false
  let i = 0
  while (i < limit) {
    const c = s[i]
    if (c === '\\' && inQuotes) {
      i = Math.min(limit, i + 2)
      continue
    }
    if (c === '"') {
      inQuotes = !inQuotes
    }
    i++
  }
  return inQuotes
}

function scanUnquotedSecretEndJs(
  s: string,
  start: number,
  stopOnParen: boolean,
  stopOnBrace: boolean,
  inJsonStr: boolean
): number {
  let e = start
  while (e < s.length) {
    const c = s[e]
    if (c === '\\') {
      let bs = 0
      while (e + bs < s.length && s[e + bs] === '\\') {
        bs++
      }
      if (e + bs >= s.length) {
        e += bs
        break
      }
      const after = s[e + bs]
      if (after === '"' || after === "'") {
        if (inJsonStr && after === '"') {
          if (bs % 2 === 0) {
            e += bs
            break
          }
          if (bs % 4 === 3) {
            e += bs + 1
            continue
          }
          if (
            e + bs + 1 < s.length &&
            !isUnquotedSecretDelimJs(s[e + bs + 1], stopOnParen, stopOnBrace)
          ) {
            e += bs + 1
            continue
          }
          e += bs - 1
          break
        }
        if (bs % 2 === 1) {
          if (
            e + bs + 1 < s.length &&
            !isUnquotedSecretDelimJs(s[e + bs + 1], stopOnParen, stopOnBrace)
          ) {
            e += bs + 1
            continue
          }
          e += bs - 1
          break
        }
        e += bs
        continue
      }

      const escapesNext = inJsonStr ? bs === 1 || bs % 4 === 2 : bs % 2 === 1
      if (escapesNext) {
        if (after === ' ') {
          const startsLongFlag =
            e + bs + 2 < s.length && s[e + bs + 1] === '-' && s[e + bs + 2] === '-'
          if (e + bs + 1 < s.length && s[e + bs + 1] !== ' ' && !startsLongFlag) {
            e += bs + 1
            continue
          }
          e += bs
          break
        }
        e += bs + 1
        continue
      }

      e += bs
      continue
    }
    if (isUnquotedSecretDelimJs(c, stopOnParen, stopOnBrace)) {
      break
    }
    e++
  }
  return e
}

const CLI_SECRET_KEY_RE =
  /^[A-Za-z0-9_-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret)$/i

function replaceAuthorizationJs(s: string): string {
  const kw = 'authorization'
  if (s.length <= kw.length) return s
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i + kw.length < s.length) {
    const c = s[i]
    if (
      (c === 'a' || c === 'A') &&
      isWordBoundaryJs(s, i) &&
      s.slice(i, i + kw.length).toLowerCase() === kw
    ) {
      let p = i + kw.length
      while (p < s.length && s[p] === ' ') p++
      if (p < s.length && (s[p] === ':' || s[p] === '=')) {
        p++
        while (p < s.length && s[p] === ' ') p++
        const valStart = p
        if (valStart < s.length) {
          let valEnd = scanQuotedSecretEndJs(s, valStart)
          if (valEnd < 0) {
            const inJsonStr = isInsideDoubleQuotedLiteralJs(s, valStart)
            const schemeMatch = /^(?:Bearer|Basic|Digest|Token) +/i.exec(s.slice(valStart))
            const afterScheme = valStart + (schemeMatch ? schemeMatch[0].length : 0)
            const e = scanUnquotedSecretEndJs(s, afterScheme, false, true, inJsonStr)
            if (e > afterScheme) {
              valEnd = e
            } else {
              const e2 = scanUnquotedSecretEndJs(s, valStart, false, true, inJsonStr)
              if (e2 > valStart) valEnd = e2
            }
          }
          if (valEnd > valStart) {
            out += `${s.slice(lastEmit, valStart)}[REDACTED]`
            i = valEnd
            lastEmit = i
            continue
          }
        }
      }
    }
    i++
  }
  return lastEmit === 0 ? s : out + s.slice(lastEmit)
}

function replaceJsonSecretKeysJs(s: string): string {
  if (s.length < 6) return s
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i < s.length) {
    const qIdx = s.indexOf('"', i)
    if (qIdx < 0) break
    i = qIdx
    const keyStart = i + 1
    let k = keyStart
    while (k < s.length && isIdentKeyCharJs(s[k], true)) k++
    if (k > keyStart && k < s.length && s[k] === '"' && SENSITIVE_OBJECT_KEY_RE.test(s.slice(keyStart, k))) {
      let p = k + 1
      while (p < s.length && s[p] === ' ') p++
      if (p < s.length && s[p] === ':') {
        p++
        while (p < s.length && s[p] === ' ') p++
        const valStart = p
        if (valStart < s.length) {
          let valEnd = scanQuotedSecretEndJs(s, valStart)
          if (valEnd < 0) {
            valEnd = scanBalancedJsonContainerEndJs(s, valStart)
          }
          if (valEnd < 0) {
            let e = valStart
            while (e < s.length && !' ,}]'.includes(s[e])) e++
            if (e > valStart) valEnd = e
          }
          if (valEnd > valStart) {
            out += `${s.slice(lastEmit, valStart)}"[REDACTED]"`
            i = valEnd
            lastEmit = i
            continue
          }
        }
      }
    }
    i++
  }
  return lastEmit === 0 ? s : out + s.slice(lastEmit)
}

function matchCliFlagValueJs(s: string, valStart: number, allowDoubleDash: boolean): number {
  if (valStart >= s.length) return -1
  const qEnd = scanQuotedSecretEndJs(s, valStart)
  if (qEnd > valStart) return qEnd
  if (!allowDoubleDash && s.startsWith('--', valStart)) return -1
  const inJsonStr = isInsideDoubleQuotedLiteralJs(s, valStart)
  const e = scanUnquotedSecretEndJs(s, valStart, true, false, inJsonStr)
  return e > valStart ? e : -1
}

function replaceCliSecretFlagsJs(s: string): string {
  if (s.length < 5) return s
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i < s.length) {
    const dashIdx = s.indexOf('-', i)
    if (dashIdx < 0) break
    const validPre = dashIdx === 0 || ' (;"\''.includes(s[dashIdx - 1])
    if (validPre) {
      const dashes = dashIdx + 1 < s.length && s[dashIdx + 1] === '-' ? 2 : 1
      const nameStart = dashIdx + dashes
      let k = nameStart
      while (k < s.length && isIdentKeyCharJs(s[k], false)) k++
      if (k > nameStart && CLI_SECRET_KEY_RE.test(s.slice(nameStart, k))) {
        let p = k
        while (p < s.length && s[p] === ' ') p++
        if (p < s.length && s[p] === '=') {
          p++
          while (p < s.length && s[p] === ' ') p++
          const valEnd = matchCliFlagValueJs(s, p, true)
          if (valEnd > p) {
            out += `${s.slice(lastEmit, p)}[REDACTED]`
            i = valEnd
            lastEmit = i
            continue
          }
        } else if (p > k && p < s.length) {
          const valEnd = matchCliFlagValueJs(s, p, false)
          if (valEnd > p) {
            out += `${s.slice(lastEmit, p)}[REDACTED]`
            i = valEnd
            lastEmit = i
            continue
          }
        }
      }
      i = Math.max(k, dashIdx + 1)
    } else {
      i = dashIdx + 1
    }
  }
  return lastEmit === 0 ? s : out + s.slice(lastEmit)
}

function replaceUnquotedSecretAssignmentsJs(s: string): string {
  if (s.length < 5) return s
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i < s.length) {
    if (isIdentKeyCharJs(s[i], true) && isWordBoundaryJs(s, i)) {
      let k = i
      while (k < s.length && isIdentKeyCharJs(s[k], true)) k++
      if (SENSITIVE_OBJECT_KEY_RE.test(s.slice(i, k))) {
        let p = k
        while (p < s.length && s[p] === ' ') p++
        if (p < s.length && (s[p] === ':' || s[p] === '=')) {
          p++
          while (p < s.length && s[p] === ' ') p++
          const sepEnd = p
          if (sepEnd < s.length) {
            let valEnd = scanQuotedSecretEndJs(s, sepEnd)
            if (valEnd < 0) {
              const inJsonStr = isInsideDoubleQuotedLiteralJs(s, sepEnd)
              const e = scanUnquotedSecretEndJs(s, sepEnd, false, true, inJsonStr)
              if (e > sepEnd) valEnd = e
            }
            if (valEnd > sepEnd) {
              out += `${s.slice(lastEmit, sepEnd)}[REDACTED]`
              i = valEnd
              lastEmit = i
              continue
            }
          }
        }
      }
      i = k
    } else {
      i++
    }
  }
  return lastEmit === 0 ? s : out + s.slice(lastEmit)
}

export function redactSensitiveTextJsFallback(
  rawInput: string,
  homeDirOverride?: string,
  maxChars: number = DEFAULT_REDACT_MAX_CHARS
): string {
  if (!rawInput) {
    return ''
  }
  const wellFormedInput = normalizeWellFormedUtf16(rawInput)
  const rawHome = normalizeWellFormedUtf16(homeDirOverride ?? os.homedir())
  const home = rawHome ? rawHome.replace(/[\\/]+$/, '') : ''

  let cleaned = wellFormedInput.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) {
    return ''
  }

  if (home && home.length > 1) {
    const replaceHomeWithBoundary = (input: string, prefix: string): string => {
      const escapedRegex = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return input.replace(new RegExp(`${escapedRegex}(?=$|[\\\\/\\s"';,)}\\]])`, 'g'), '~')
    }
    const escapedHome = home.replace(/\\/g, '\\\\')
    if (escapedHome !== home) {
      cleaned = replaceHomeWithBoundary(cleaned, escapedHome)
    }
    cleaned = replaceHomeWithBoundary(cleaned, home)
  }

  cleaned = cleaned
    .replace(/\/Users\/[^/\s"';,)}]+/g, '~')
    .replace(/\/home\/[^/\s"';,)}]+/g, '~')
    .replace(/[A-Za-z]:\\\\Users\\\\[^\\\s"';,)}]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"';,)}]+/g, '~')
    .replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')

  cleaned = replaceAuthorizationJs(cleaned)
  cleaned = cleaned.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  cleaned = replaceJsonSecretKeysJs(cleaned)
  cleaned = replaceCliSecretFlagsJs(cleaned)
  cleaned = replaceUnquotedSecretAssignmentsJs(cleaned)

  cleaned = cleaned
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{2,}\b/g, '[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED]')

  return truncateUtf16Safe(cleaned, maxChars)
}

function toPositiveIntJs(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v + 0.5) : 0
}

function parseTimestampMsJs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    return Number.isFinite(ms) && ms > 0 ? ms : null
  }
  return null
}

function parseSingleLineJsFallback(
  chunkBytes: Uint8Array,
  lineStartOffset: number,
  lineEndOffset: number,
  format: JsonlScanFormat,
  codexLastTotal: number,
  codexLatestModel: string | null
): {
  record: ScannedJsonlRecord | null
  nextLastTotal: number
  nextLatestModel: string | null
} {
  if (lineEndOffset <= lineStartOffset) {
    return { record: null, nextLastTotal: codexLastTotal, nextLatestModel: codexLatestModel }
  }
  const lineStr = utf8Decoder.decode(chunkBytes.subarray(lineStartOffset, lineEndOffset)).trim()
  if (lineStr.length < 2 || !lineStr.startsWith('{') || !lineStr.endsWith('}')) {
    return { record: null, nextLastTotal: codexLastTotal, nextLatestModel: codexLatestModel }
  }
  try {
    const obj = JSON.parse(lineStr) as Record<string, unknown>
    if (!obj || typeof obj !== 'object') {
      return { record: null, nextLastTotal: codexLastTotal, nextLatestModel: codexLatestModel }
    }
    if (format === 'antigravity') {
      return {
        record: extractAntigravityRecordJs(obj, lineStartOffset, lineEndOffset),
        nextLastTotal: codexLastTotal,
        nextLatestModel: codexLatestModel
      }
    }
    if (format === 'claude') {
      return {
        record: extractClaudeRecordJs(obj, lineStartOffset, lineEndOffset),
        nextLastTotal: codexLastTotal,
        nextLatestModel: codexLatestModel
      }
    }
    return extractCodexRecordJs(
      obj,
      lineStartOffset,
      lineEndOffset,
      codexLastTotal,
      codexLatestModel
    )
  } catch {
    return { record: null, nextLastTotal: codexLastTotal, nextLatestModel: codexLatestModel }
  }
}

export function scanJsonlChunkJsFallback(
  chunkInput: Uint8Array | string,
  format: JsonlScanFormat,
  options?: ScanJsonlChunkOptions
): ScanJsonlChunkResult {
  const flushTrailing = Boolean(options?.flushTrailingLine)
  let codexLastTotal =
    typeof options?.codexLastTotalTokens === 'number' && Number.isFinite(options.codexLastTotalTokens)
      ? options.codexLastTotalTokens
      : -1

  const chunk = toUtf8Bytes(chunkInput)
  if (chunk.byteLength === 0) {
    return {
      records: [],
      consumedBytes: 0,
      trailingPartialBytes: 0,
      scannedLineCount: 0,
      nextCodexLastTotalTokens: codexLastTotal,
      engine: 'js-fallback'
    }
  }

  let consumedBytes = 0
  if (flushTrailing) {
    consumedBytes = chunk.byteLength
  } else {
    let lastNl = -1
    for (let i = chunk.byteLength - 1; i >= 0; i--) {
      if (chunk[i] === 0x0a) {
        lastNl = i
        break
      }
    }
    consumedBytes = lastNl >= 0 ? lastNl + 1 : 0
  }

  const trailingPartialBytes = chunk.byteLength - consumedBytes
  const records: ScannedJsonlRecord[] = []
  let scannedLineCount = 0
  let codexLatestModel: string | null =
    typeof options?.codexInitialModel === 'string' && options.codexInitialModel.trim()
      ? options.codexInitialModel.trim()
      : null

  let lineStart = 0
  while (lineStart < consumedBytes) {
    let nlPos = -1
    for (let i = lineStart; i < consumedBytes; i++) {
      if (chunk[i] === 0x0a) {
        nlPos = i
        break
      }
    }
    const rawEnd = nlPos >= 0 ? nlPos : consumedBytes
    const nextStart = nlPos >= 0 ? nlPos + 1 : consumedBytes
    const lineEnd = rawEnd > lineStart && chunk[rawEnd - 1] === 0x0d ? rawEnd - 1 : rawEnd
    scannedLineCount++

    if (lineEnd > lineStart) {
      const parsed = parseSingleLineJsFallback(
        chunk,
        lineStart,
        lineEnd,
        format,
        codexLastTotal,
        codexLatestModel
      )
      codexLastTotal = parsed.nextLastTotal
      codexLatestModel = parsed.nextLatestModel
      if (parsed.record) {
        records.push(parsed.record)
      }
    }

    lineStart = nextStart
  }

  return {
    records,
    consumedBytes,
    trailingPartialBytes,
    scannedLineCount,
    nextCodexLastTotalTokens: codexLastTotal,
    engine: 'js-fallback'
  }
}

function extractAntigravityRecordJs(
  obj: Record<string, unknown>,
  lineStartOffset: number,
  lineEndOffset: number
): ScannedTokenUsageRecord | null {
  const recType = typeof obj.type === 'string' ? obj.type.trim().toUpperCase() : ''
  const nestedUsage =
    obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : null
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

  const uncachedInputTokens = toPositiveIntJs(obj.input_tokens ?? nestedUsage?.input_tokens)
  const cacheReadInputTokens = toPositiveIntJs(
    obj.cache_read_tokens ??
      obj.cache_read_input_tokens ??
      nestedUsage?.cache_read_tokens ??
      nestedUsage?.cache_read_input_tokens
  )
  const cacheWriteInputTokens = toPositiveIntJs(
    obj.cache_write_tokens ??
      obj.cache_creation_input_tokens ??
      nestedUsage?.cache_write_tokens ??
      nestedUsage?.cache_creation_input_tokens
  )
  const totalOutputTokens = toPositiveIntJs(obj.output_tokens ?? nestedUsage?.output_tokens)
  const totalInputTokens = uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens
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
      ? Math.floor(rawThinkingNum + 0.5)
      : null
  const visibleOutputTokens =
    thinkingTokens !== null && totalOutputTokens >= thinkingTokens
      ? totalOutputTokens - thinkingTokens
      : null

  const logModel = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
  const timestampMs =
    parseTimestampMsJs(obj.created_at) ??
    parseTimestampMsJs(obj.timestamp) ??
    parseTimestampMsJs(obj.completed_at)
  const dedupKey =
    typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
      ? `step:${obj.step_index}`
      : null

  return {
    kind: 'step',
    lineStartOffset,
    lineEndOffset,
    dedupKey,
    cumulativeTotalTokens: null,
    timestampMs,
    uncachedInputTokens,
    cacheWriteInputTokens,
    cacheReadInputTokens,
    totalOutputTokens,
    thinkingTokens,
    visibleOutputTokens,
    totalInputTokens,
    logModel
  }
}

function extractClaudeRecordJs(
  parsed: Record<string, unknown>,
  lineStartOffset: number,
  lineEndOffset: number
): ScannedTokenUsageRecord | null {
  const msg =
    parsed.message && typeof parsed.message === 'object'
      ? (parsed.message as Record<string, unknown>)
      : null
  const usage =
    msg?.usage && typeof msg.usage === 'object' ? (msg.usage as Record<string, unknown>) : null
  if (!usage) {
    return null
  }

  const uncachedInputTokens = toPositiveIntJs(usage.input_tokens)
  const cacheWriteInputTokens = toPositiveIntJs(usage.cache_creation_input_tokens)
  const cacheReadInputTokens = toPositiveIntJs(usage.cache_read_input_tokens)
  const totalOutputTokens = toPositiveIntJs(usage.output_tokens)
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
      ? Math.floor(rawThinking + 0.5)
      : null
  const visibleOutputTokens =
    thinkingTokens !== null ? Math.max(0, totalOutputTokens - thinkingTokens) : null
  const totalInputTokens = uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens
  if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
    return null
  }

  const logModel =
    typeof msg?.model === 'string' && msg.model.trim()
      ? msg.model.trim()
      : typeof parsed.requestedModel === 'string' && parsed.requestedModel.trim()
        ? parsed.requestedModel.trim()
        : null
  const msgId = typeof msg?.id === 'string' && msg.id.trim() ? msg.id.trim() : null

  return {
    kind: 'step',
    lineStartOffset,
    lineEndOffset,
    dedupKey: msgId ? `id:${msgId}` : null,
    cumulativeTotalTokens: null,
    timestampMs: parseTimestampMsJs(parsed.timestamp ?? msg?.timestamp),
    uncachedInputTokens,
    cacheWriteInputTokens,
    cacheReadInputTokens,
    totalOutputTokens,
    thinkingTokens,
    visibleOutputTokens,
    totalInputTokens,
    logModel
  }
}

function extractCodexRecordJs(
  parsed: Record<string, unknown>,
  lineStartOffset: number,
  lineEndOffset: number,
  lastTotalTokens: number,
  latestModel: string | null
): {
  record: ScannedJsonlRecord | null
  nextLastTotal: number
  nextLatestModel: string | null
} {
  const payload =
    parsed.payload && typeof parsed.payload === 'object'
      ? (parsed.payload as Record<string, unknown>)
      : null
  if (!payload) {
    return { record: null, nextLastTotal: lastTotalTokens, nextLatestModel: latestModel }
  }

  if (parsed.type === 'session_meta') {
    const sessionMetaId =
      typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : null
    const metaModel =
      typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : null
    return {
      record: {
        kind: 'session_meta',
        lineStartOffset,
        lineEndOffset,
        sessionMetaId,
        logModel: metaModel
      },
      nextLastTotal: lastTotalTokens,
      nextLatestModel: metaModel ?? latestModel
    }
  }

  if (parsed.type !== 'event_msg' || payload.type !== 'token_count') {
    return { record: null, nextLastTotal: lastTotalTokens, nextLatestModel: latestModel }
  }

  const info =
    payload.info && typeof payload.info === 'object' ? (payload.info as Record<string, unknown>) : null
  const lastUsage =
    info?.last_token_usage && typeof info.last_token_usage === 'object'
      ? (info.last_token_usage as Record<string, unknown>)
      : null
  if (!lastUsage) {
    return { record: null, nextLastTotal: lastTotalTokens, nextLatestModel: latestModel }
  }

  const totalInfo =
    info?.total_token_usage && typeof info.total_token_usage === 'object'
      ? (info.total_token_usage as Record<string, unknown>)
      : null
  const cumulativeTotal =
    typeof totalInfo?.total_tokens === 'number' && Number.isFinite(totalInfo.total_tokens)
      ? totalInfo.total_tokens
      : null
  let nextLastTotal = lastTotalTokens
  if (cumulativeTotal !== null) {
    if (cumulativeTotal <= lastTotalTokens) {
      return { record: null, nextLastTotal: lastTotalTokens, nextLatestModel: latestModel }
    }
    nextLastTotal = cumulativeTotal
  }

  const rawInput = toPositiveIntJs(lastUsage.input_tokens)
  const cacheReadInputTokens = toPositiveIntJs(lastUsage.cached_input_tokens)
  const cacheWriteInputTokens = toPositiveIntJs(lastUsage.cache_write_input_tokens)
  const uncachedInputTokens = Math.max(0, rawInput - cacheReadInputTokens - cacheWriteInputTokens)
  const totalOutputTokens = toPositiveIntJs(lastUsage.output_tokens)
  const rawReasoning =
    typeof lastUsage.reasoning_output_tokens === 'number'
      ? lastUsage.reasoning_output_tokens
      : null
  const thinkingTokens =
    rawReasoning !== null && Number.isFinite(rawReasoning) && rawReasoning >= 0
      ? Math.floor(rawReasoning + 0.5)
      : null
  const visibleOutputTokens =
    thinkingTokens !== null ? Math.max(0, totalOutputTokens - thinkingTokens) : null
  const totalInputTokens = uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens
  if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
    return { record: null, nextLastTotal, nextLatestModel: latestModel }
  }

  const stepModel =
    typeof info?.model === 'string' && info.model.trim()
      ? info.model.trim()
      : typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : latestModel
  const nextLatestModel = stepModel ?? latestModel

  return {
    record: {
      kind: 'step',
      lineStartOffset,
      lineEndOffset,
      dedupKey: null,
      cumulativeTotalTokens: cumulativeTotal,
      timestampMs: parseTimestampMsJs(parsed.timestamp),
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: stepModel
    },
    nextLastTotal,
    nextLatestModel
  }
}

// ============================================================================
// WASM Linear-Memory Bridge & Engine Factory
// ============================================================================

export function createRustWasmEngine(
  explicitWasmBytes?: Uint8Array | null
): RustWasmEngine {
  let wasm: RustCoreWasmExports | null = null
  let loadError: string | null = null
  let wasmByteLength = 0

  if (explicitWasmBytes === null) {
    loadError = 'Forced pure-TS fallback (explicitWasmBytes = null)'
  } else {
    const candidate =
      explicitWasmBytes !== undefined ? { bytes: explicitWasmBytes, error: null } : loadDefaultWasmBytes()
    if (candidate.bytes) {
      try {
        wasm = instantiateRustCore(candidate.bytes)
        wasmByteLength = candidate.bytes.byteLength
      } catch (err) {
        wasm = null
        loadError = err instanceof Error ? err.message : String(err)
      }
    } else {
      loadError = candidate.error ?? 'WASM binary unavailable'
    }
  }

  let scratchPtr = 0
  let scratchCap = 0
  let homeScratchPtr = 0
  let cachedHomeStr: string | null = null
  let cachedHomeLen = 0
  let cachedMemBuffer: ArrayBuffer | null = null
  let cachedMemU8: Uint8Array | null = null

  function getMemU8(w: RustCoreWasmExports): Uint8Array {
    if (cachedMemBuffer !== w.memory.buffer || !cachedMemU8) {
      cachedMemBuffer = w.memory.buffer
      cachedMemU8 = new Uint8Array(cachedMemBuffer)
    }
    return cachedMemU8
  }

  function ensureScratchCapacity(w: RustCoreWasmExports, needed: number): number {
    if (scratchCap < needed) {
      if (scratchPtr !== 0 && scratchCap > 0) {
        w.dealloc(scratchPtr, scratchCap)
        scratchPtr = 0
        scratchCap = 0
      }
      let nextCap = Math.max(INITIAL_SCRATCH_BYTES, needed)
      if (nextCap < MAX_RETAINED_SCRATCH_BYTES) {
        nextCap = Math.min(MAX_RETAINED_SCRATCH_BYTES, 1 << Math.ceil(Math.log2(nextCap)))
      }
      const ptr = w.alloc(nextCap)
      if (!ptr) {
        throw new Error(`WASM alloc(${nextCap}) failed`)
      }
      scratchPtr = ptr
      scratchCap = nextCap
    }
    return scratchPtr
  }

  function ensureHomeInWasm(w: RustCoreWasmExports, rawHome: string): { ptr: number; len: number } {
    if (!rawHome) {
      return { ptr: 0, len: 0 }
    }
    if (cachedHomeStr === rawHome && homeScratchPtr !== 0) {
      return { ptr: homeScratchPtr, len: cachedHomeLen }
    }
    const maxBytes = rawHome.length * 3
    if (maxBytes <= MAX_CACHED_HOME_BYTES) {
      if (homeScratchPtr === 0) {
        homeScratchPtr = w.alloc(MAX_CACHED_HOME_BYTES)
        if (!homeScratchPtr) {
          throw new Error(`WASM alloc(${MAX_CACHED_HOME_BYTES}) failed`)
        }
      }
      const mem = getMemU8(w)
      const res = utf8Encoder.encodeInto(
        rawHome,
        mem.subarray(homeScratchPtr, homeScratchPtr + MAX_CACHED_HOME_BYTES)
      )
      cachedHomeStr = rawHome
      cachedHomeLen = res.written
      return { ptr: homeScratchPtr, len: res.written }
    }
    const hb = Buffer.from(rawHome, 'utf8')
    const ptr = ensureScratchCapacity(w, hb.byteLength)
    getMemU8(w).set(hb, ptr)
    return { ptr, len: hb.byteLength }
  }

  function withInputBytes<T>(bytes: Uint8Array, fn: (w: RustCoreWasmExports, ptr: number, len: number) => T): T {
    const w = wasm!
    const needed = bytes.byteLength
    if (needed === 0) {
      return fn(w, 0, 0)
    }
    if (needed <= MAX_RETAINED_SCRATCH_BYTES) {
      const ptr = ensureScratchCapacity(w, needed)
      getMemU8(w).set(bytes, ptr)
      return fn(w, ptr, needed)
    }

    const tempPtr = w.alloc(needed)
    if (!tempPtr) {
      throw new Error(`WASM alloc(${needed}) failed`)
    }
    try {
      getMemU8(w).set(bytes, tempPtr)
      return fn(w, tempPtr, needed)
    } finally {
      w.dealloc(tempPtr, needed)
    }
  }

  function decodeScanResultFromMemory(
    w: RustCoreWasmExports,
    totalBytes: number,
    chunkBytes: Uint8Array,
    format: JsonlScanFormat,
    options?: ScanJsonlChunkOptions
  ): ScanJsonlChunkResult {
    const resPtr = w.get_result_ptr()
    const memBuf = w.memory.buffer
    const view = new DataView(memBuf, resPtr, totalBytes)

    const consumedBytes = view.getUint32(0, true)
    const trailingPartialBytes = view.getUint32(4, true)
    const scannedLineCount = view.getUint32(8, true)
    const recordCount = view.getUint32(12, true)
    const wasmCodexLastTotal = view.getFloat64(16, true)

    // Pre-check if any line requested JS fallback (`RECORD_KIND_FALLBACK_LINE`).
    // Replaying the chunk through the unified sequential JS state machine when a fallback
    // line is present guarantees 100% single-machine consistency for Codex zero-usage
    // cumulative watermarks and `A -> B -> omitted` model inheritance.
    for (let idx = 0; idx < recordCount; idx++) {
      const kindCode = view.getUint32(HEADER_BYTES + idx * RECORD_BYTES, true)
      if (kindCode === RECORD_KIND_FALLBACK_LINE) {
        return scanJsonlChunkJsFallback(chunkBytes, format, options)
      }
    }

    const records: ScannedJsonlRecord[] = new Array(recordCount)
    const poolBase = resPtr + HEADER_BYTES + recordCount * RECORD_BYTES
    const memBytes = getMemU8(w)
    let inheritedCodexModel: string | null =
      typeof options?.codexInitialModel === 'string' && options.codexInitialModel.trim()
        ? options.codexInitialModel.trim()
        : null

    const readPoolString = (off: number, len: number): string | null => {
      if (len === 0) return null
      return utf8Decoder.decode(memBytes.subarray(poolBase + off, poolBase + off + len))
    }

    for (let idx = 0; idx < recordCount; idx++) {
      const base = HEADER_BYTES + idx * RECORD_BYTES
      const kindCode = view.getUint32(base, true)
      const flags = view.getUint32(base + 4, true)
      const lineStartOffset = view.getUint32(base + 8, true)
      const lineEndOffset = view.getUint32(base + 12, true)

      const dedupKeyOff = view.getUint32(base + 88, true)
      const dedupKeyLen = view.getUint32(base + 92, true)
      const modelOff = view.getUint32(base + 96, true)
      const modelLen = view.getUint32(base + 100, true)

      const rawLogModel = readPoolString(modelOff, modelLen)

      if (kindCode === RECORD_KIND_SESSION_META) {
        if (rawLogModel) {
          inheritedCodexModel = rawLogModel
        }
        records[idx] = {
          kind: 'session_meta',
          lineStartOffset,
          lineEndOffset,
          sessionMetaId: readPoolString(dedupKeyOff, dedupKeyLen),
          logModel: rawLogModel
        }
        continue
      }

      const cumulativeTotalTokens =
        (flags & FLAG_HAS_CUMULATIVE_TOTAL_TOKENS) !== 0 ? view.getFloat64(base + 80, true) : null

      const effectiveLogModel: string | null =
        format === 'codex' ? (rawLogModel ?? inheritedCodexModel) : rawLogModel
      if (format === 'codex' && effectiveLogModel) {
        inheritedCodexModel = effectiveLogModel
      }

      let timestampMs: number | null = null
      if ((flags & FLAG_HAS_TIMESTAMP_MS) !== 0) {
        timestampMs = view.getFloat64(base + 16, true)
      } else if ((flags & FLAG_HAS_RAW_TIMESTAMP_STR) !== 0) {
        const rawTsOff = view.getUint32(base + 104, true)
        const rawTsLen = view.getUint32(base + 108, true)
        const rawTsStr = readPoolString(rawTsOff, rawTsLen)
        if (rawTsStr) {
          const parsedMs = Date.parse(rawTsStr)
          if (Number.isFinite(parsedMs) && parsedMs > 0) {
            timestampMs = parsedMs
          }
        }
      }

      records[idx] = {
        kind: 'step',
        lineStartOffset,
        lineEndOffset,
        dedupKey: readPoolString(dedupKeyOff, dedupKeyLen),
        cumulativeTotalTokens,
        timestampMs,
        uncachedInputTokens: view.getFloat64(base + 24, true),
        cacheWriteInputTokens: view.getFloat64(base + 32, true),
        cacheReadInputTokens: view.getFloat64(base + 40, true),
        totalOutputTokens: view.getFloat64(base + 48, true),
        thinkingTokens:
          (flags & FLAG_HAS_THINKING_TOKENS) !== 0 ? view.getFloat64(base + 56, true) : null,
        visibleOutputTokens:
          (flags & FLAG_HAS_VISIBLE_OUTPUT_TOKENS) !== 0 ? view.getFloat64(base + 64, true) : null,
        totalInputTokens: view.getFloat64(base + 72, true),
        logModel: effectiveLogModel
      }
    }

    return {
      records,
      consumedBytes,
      trailingPartialBytes,
      scannedLineCount,
      nextCodexLastTotalTokens: wasmCodexLastTotal,
      engine: 'wasm'
    }
  }

  function hashSnapshotFnv1a64BigInt(input: string | Uint8Array): bigint {
    if (!wasm) {
      return hashSnapshotFnv1a64BigIntJsFallback(input)
    }
    const bytes = toUtf8Bytes(input)
    const raw = withInputBytes(bytes, (w, ptr, len) => w.hash_snapshot_fnv1a64(ptr, len))
    return BigInt.asUintN(64, raw)
  }

  function hashSnapshotFnv1a64(input: string | Uint8Array): string {
    return hashSnapshotFnv1a64BigInt(input).toString(16).padStart(16, '0')
  }

  function redactSensitiveText(
    rawInput: string,
    homeDirOverride?: string,
    maxChars: number = DEFAULT_REDACT_MAX_CHARS
  ): string {
    if (!rawInput) {
      return ''
    }
    if (!wasm) {
      return redactSensitiveTextJsFallback(rawInput, homeDirOverride, maxChars)
    }
    const w = wasm
    const rawHome = homeDirOverride ?? os.homedir()
    const capChars = maxChars <= 0 ? 0 : Math.floor(maxChars)
    const maxUtf8Bytes = rawInput.length * 3

    if (maxUtf8Bytes <= MAX_RETAINED_SCRATCH_BYTES && rawHome.length * 3 <= MAX_CACHED_HOME_BYTES) {
      const homeSlice = ensureHomeInWasm(w, rawHome)
      const textPtr = ensureScratchCapacity(w, Math.max(64, maxUtf8Bytes))
      const mem = getMemU8(w)
      const encoded = utf8Encoder.encodeInto(
        rawInput,
        mem.subarray(textPtr, textPtr + maxUtf8Bytes)
      )
      const outLen = w.redact_sensitive_text(
        textPtr,
        encoded.written,
        homeSlice.ptr,
        homeSlice.len,
        capChars
      )
      if (outLen === 0) {
        return ''
      }
      const outPtr = w.get_result_ptr()
      return utf8Decoder.decode(getMemU8(w).subarray(outPtr, outPtr + outLen))
    }

    const textBytes = Buffer.from(rawInput, 'utf8')
    const homeBytes = rawHome ? Buffer.from(rawHome, 'utf8') : new Uint8Array(0)
    const combined = new Uint8Array(textBytes.byteLength + homeBytes.byteLength)
    combined.set(textBytes, 0)
    combined.set(homeBytes, textBytes.byteLength)

    return withInputBytes(combined, (inst, ptr) => {
      const outLen = inst.redact_sensitive_text(
        ptr,
        textBytes.byteLength,
        ptr + textBytes.byteLength,
        homeBytes.byteLength,
        capChars
      )
      if (outLen === 0) {
        return ''
      }
      const outPtr = inst.get_result_ptr()
      return utf8Decoder.decode(getMemU8(inst).subarray(outPtr, outPtr + outLen))
    })
  }

  function redactSensitiveValue(
    rawInput: unknown,
    homeDirOverride?: string,
    maxChars: number = DEFAULT_REDACT_MAX_CHARS
  ): string {
    const str = stringifyUnknownForRedaction(rawInput, (leaf) =>
      redactSensitiveText(leaf, homeDirOverride, 0)
    )
    if (!str) {
      return ''
    }
    return redactSensitiveText(str, homeDirOverride, maxChars)
  }

  function scanJsonlChunk(
    chunk: Uint8Array | string,
    format: JsonlScanFormat,
    options?: ScanJsonlChunkOptions
  ): ScanJsonlChunkResult {
    if (!wasm) {
      return scanJsonlChunkJsFallback(chunk, format, options)
    }
    const bytes = toUtf8Bytes(chunk)
    const formatCode = FORMAT_CODE_MAP[format] ?? FORMAT_CODE_MAP.antigravity
    const flushFlag = options?.flushTrailingLine ? 1 : 0
    const initialCodexLastTotal =
      typeof options?.codexLastTotalTokens === 'number' && Number.isFinite(options.codexLastTotalTokens)
        ? options.codexLastTotalTokens
        : -1

    return withInputBytes(bytes, (w, ptr, len) => {
      const outBytes = w.scan_jsonl_chunk(ptr, len, formatCode, flushFlag, initialCodexLastTotal)
      if (outBytes < HEADER_BYTES) {
        throw new Error(`Unexpected scan_jsonl_chunk result size: ${outBytes}`)
      }
      return decodeScanResultFromMemory(w, outBytes, bytes, format, options)
    })
  }

  function parseJsonlTranscriptFast(
    content: Uint8Array | string,
    format: JsonlScanFormat
  ): ParsedJsonlTranscriptResult {
    const scanned = scanJsonlChunk(content, format, { flushTrailingLine: true })
    return accumulateScannedJsonlRecords(scanned.records, format, scanned.engine)
  }

  return {
    get isWasmLoaded() {
      return wasm !== null
    },
    get loadError() {
      return loadError
    },
    get wasmByteLength() {
      return wasmByteLength
    },
    hashSnapshotFnv1a64,
    hashSnapshotFnv1a64BigInt,
    redactSensitiveText,
    redactSensitiveValue,
    scanJsonlChunk,
    parseJsonlTranscriptFast
  }
}

export function accumulateScannedJsonlRecords(
  records: readonly ScannedJsonlRecord[],
  format: JsonlScanFormat,
  engine: 'wasm' | 'js-fallback' = 'wasm'
): ParsedJsonlTranscriptResult {
  if (format === 'codex') {
    const steps: FastTokenStep[] = []
    let latestModel: string | null = null
    let sessionMetaId: string | null = null
    let lastTotalTokens = -1

    for (const rec of records) {
      if (rec.kind === 'session_meta') {
        if (rec.sessionMetaId) sessionMetaId = rec.sessionMetaId
        if (rec.logModel) latestModel = rec.logModel
        continue
      }
      if (rec.cumulativeTotalTokens !== null) {
        if (rec.cumulativeTotalTokens <= lastTotalTokens) {
          continue
        }
        lastTotalTokens = rec.cumulativeTotalTokens
      }
      const stepModel = rec.logModel ?? latestModel
      if (stepModel) {
        latestModel = stepModel
      }
      steps.push({
        timestampMs: rec.timestampMs,
        uncachedInputTokens: rec.uncachedInputTokens,
        cacheWriteInputTokens: rec.cacheWriteInputTokens,
        cacheReadInputTokens: rec.cacheReadInputTokens,
        totalOutputTokens: rec.totalOutputTokens,
        thinkingTokens: rec.thinkingTokens,
        visibleOutputTokens: rec.visibleOutputTokens,
        totalInputTokens: rec.totalInputTokens,
        logModel: stepModel,
        isEstimated: false
      })
    }
    return { steps, logModel: latestModel, sessionMetaId, engine }
  }

  const orderedKeys: string[] = []
  const byKey = new Map<string, FastTokenStep>()
  let latestModel: string | null = null
  let anonSeq = 0

  for (const rec of records) {
    if (rec.kind !== 'step') {
      continue
    }
    if (rec.logModel) {
      latestModel = rec.logModel
    }
    const key = rec.dedupKey ?? `anon:${anonSeq++}`
    if (!byKey.has(key)) {
      orderedKeys.push(key)
    }
    byKey.set(key, {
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
    })
  }

  return {
    steps: orderedKeys.map((k) => byKey.get(k)!),
    logModel: latestModel,
    sessionMetaId: null,
    engine
  }
}

const defaultEngine = createRustWasmEngine()

export function isRustWasmLoaded(): boolean {
  return defaultEngine.isWasmLoaded
}

export function getRustWasmLoadError(): string | null {
  return defaultEngine.loadError
}

export function getRustWasmByteLength(): number {
  return defaultEngine.wasmByteLength
}

export function hashSnapshotFnv1a64(input: string | Uint8Array): string {
  return defaultEngine.hashSnapshotFnv1a64(input)
}

export function hashSnapshotFnv1a64BigInt(input: string | Uint8Array): bigint {
  return defaultEngine.hashSnapshotFnv1a64BigInt(input)
}

export function redactSensitiveText(
  rawInput: string,
  homeDirOverride?: string,
  maxChars: number = DEFAULT_REDACT_MAX_CHARS
): string {
  return defaultEngine.redactSensitiveText(rawInput, homeDirOverride, maxChars)
}

export function redactSensitiveValue(
  rawInput: unknown,
  homeDirOverride?: string,
  maxChars: number = DEFAULT_REDACT_MAX_CHARS
): string {
  return defaultEngine.redactSensitiveValue(rawInput, homeDirOverride, maxChars)
}

export function scanJsonlChunk(
  chunk: Uint8Array | string,
  format: JsonlScanFormat,
  options?: ScanJsonlChunkOptions
): ScanJsonlChunkResult {
  return defaultEngine.scanJsonlChunk(chunk, format, options)
}

export function parseJsonlTranscriptFast(
  content: Uint8Array | string,
  format: JsonlScanFormat
): ParsedJsonlTranscriptResult {
  return defaultEngine.parseJsonlTranscriptFast(content, format)
}
