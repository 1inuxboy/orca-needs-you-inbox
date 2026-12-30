import * as os from 'node:os'

export const DEFAULT_REDACT_MAX_CHARS = 120

/**
 * Four 16-bit V8 SMI limbs representing a 64-bit FNV-1a hash state
 * (`offset = 0xcbf29ce484222325`, `prime = 0x00000100000001b3`).
 * Zero BigInt heap churn, exact bit-for-bit match with standard 64-bit FNV-1a.
 */
export type Fnv1a64State = {
  h0: number
  h1: number
  h2: number
  h3: number
}

export function createFnv1a64State(): Fnv1a64State {
  return {
    h0: 0x2325,
    h1: 0x8422,
    h2: 0x9ce4,
    h3: 0xcbf2
  }
}

export function cloneFnv1a64State(state: Fnv1a64State): Fnv1a64State {
  return {
    h0: state.h0,
    h1: state.h1,
    h2: state.h2,
    h3: state.h3
  }
}

/**
 * Streams a `Uint8Array` chunk or UTF-8 `string` into a mutable 64-bit FNV-1a state.
 * Chunk-boundary invariant: feeding `[a, b]` produces the exact same state as feeding `a + b`.
 */
export function fnv1a64Update(
  state: Fnv1a64State,
  input: string | Uint8Array
): Fnv1a64State {
  let h0 = state.h0
  let h1 = state.h1
  let h2 = state.h2
  let h3 = state.h3

  const mixByte = (byte: number): void => {
    h0 ^= byte & 0xff
    const p0 = h0 * 0x01b3
    const n0 = p0 & 0xffff
    const p1 = h1 * 0x01b3 + (p0 >>> 16)
    const n1 = p1 & 0xffff
    const p2 = h2 * 0x01b3 + (p1 >>> 16) + ((h0 & 0xff) << 8)
    const n2 = p2 & 0xffff
    const p3 = h3 * 0x01b3 + (p2 >>> 16) + (h0 >>> 8) + ((h1 & 0xff) << 8)
    const n3 = p3 & 0xffff
    h0 = n0
    h1 = n1
    h2 = n2
    h3 = n3
  }

  if (typeof input !== 'string') {
    let lo = (h0 | (h1 << 16)) | 0
    let hi = (h2 | (h3 << 16)) | 0
    const len = input.byteLength
    for (let i = 0; i < len; i++) {
      lo ^= input[i]
      const l0 = (lo & 0xffff) * 0x01b3
      const l1 = (lo >>> 16) * 0x01b3 + (l0 >>> 16)
      hi = (Math.imul(hi, 0x01b3) + (l1 >>> 16) + (lo << 8)) | 0
      lo = (l0 & 0xffff) | (l1 << 16)
    }
    h0 = lo & 0xffff
    h1 = lo >>> 16
    h2 = hi & 0xffff
    h3 = hi >>> 16
  } else {
    const len = input.length
    for (let i = 0; i < len; i++) {
      const code = input.charCodeAt(i)
      if (code < 0x80) {
        mixByte(code)
      } else if (code < 0x800) {
        mixByte(0xc0 | (code >> 6))
        mixByte(0x80 | (code & 0x3f))
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        const next = input.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000
          mixByte(0xf0 | (cp >> 18))
          mixByte(0x80 | ((cp >> 12) & 0x3f))
          mixByte(0x80 | ((cp >> 6) & 0x3f))
          mixByte(0x80 | (cp & 0x3f))
          i += 1
        } else {
          mixByte(0xef)
          mixByte(0xbf)
          mixByte(0xbd)
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        mixByte(0xef)
        mixByte(0xbf)
        mixByte(0xbd)
      } else {
        mixByte(0xe0 | (code >> 12))
        mixByte(0x80 | ((code >> 6) & 0x3f))
        mixByte(0x80 | (code & 0x3f))
      }
    }
  }

  state.h0 = h0
  state.h1 = h1
  state.h2 = h2
  state.h3 = h3
  return state
}

export function fnv1a64DigestHex(state: Fnv1a64State): string {
  return (
    state.h3.toString(16).padStart(4, '0') +
    state.h2.toString(16).padStart(4, '0') +
    state.h1.toString(16).padStart(4, '0') +
    state.h0.toString(16).padStart(4, '0')
  )
}

export function fnv1a64DigestBigInt(state: Fnv1a64State): bigint {
  return (
    (BigInt(state.h3) << 48n) |
    (BigInt(state.h2) << 32n) |
    (BigInt(state.h1) << 16n) |
    BigInt(state.h0)
  )
}

/**
 * Single-shot 64-bit FNV-1a hex digest over a UTF-8 string or raw `Uint8Array`.
 */
export function hashSnapshotFnv1a64(input: string | Uint8Array): string {
  const state = createFnv1a64State()
  fnv1a64Update(state, input)
  return fnv1a64DigestHex(state)
}

/**
 * Single-shot 64-bit FNV-1a BigInt digest over a UTF-8 string or raw `Uint8Array`.
 */
export function hashSnapshotFnv1a64BigInt(input: string | Uint8Array): bigint {
  const state = createFnv1a64State()
  fnv1a64Update(state, input)
  return fnv1a64DigestBigInt(state)
}

const SENSITIVE_OBJECT_KEY_RE =
  /^[A-Za-z0-9_.-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret|authorization|auth)$/i
const CLI_SECRET_KEY_RE =
  /^[A-Za-z0-9_-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret)$/i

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
 * Truncates to `<= maxChars` UTF-16 code units without splitting an astral surrogate pair.
 */
export function truncateUtf16Safe(cleaned: string, maxChars: number): string {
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

function scanQuotedSecretEnd(s: string, start: number): number {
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

function scanBalancedJsonContainerEnd(s: string, start: number): number {
  if (start >= s.length || (s[start] !== '{' && s[start] !== '[')) {
    return -1
  }
  let depth = 0
  let p = start
  while (p < s.length) {
    const c = s[p]
    if (c === '"' || c === "'") {
      const qEnd = scanQuotedSecretEnd(s, p)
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

function isIdentKeyChar(ch: string, allowDot: boolean): boolean {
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

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  )
}

function isWordBoundary(s: string, pos: number): boolean {
  const left = pos > 0 && isWordChar(s[pos - 1])
  const right = pos < s.length && isWordChar(s[pos])
  return left !== right
}

function isUnquotedSecretDelim(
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

function isInsideDoubleQuotedLiteral(s: string, pos: number): boolean {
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

function scanUnquotedSecretEnd(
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
            !isUnquotedSecretDelim(s[e + bs + 1], stopOnParen, stopOnBrace)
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
            !isUnquotedSecretDelim(s[e + bs + 1], stopOnParen, stopOnBrace)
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
    if (isUnquotedSecretDelim(c, stopOnParen, stopOnBrace)) {
      break
    }
    e++
  }
  return e
}

function replaceAuthorization(s: string): string {
  const kw = 'authorization'
  if (s.length <= kw.length) return s
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i + kw.length < s.length) {
    const c = s[i]
    if (
      (c === 'a' || c === 'A') &&
      isWordBoundary(s, i) &&
      s.slice(i, i + kw.length).toLowerCase() === kw
    ) {
      let p = i + kw.length
      while (p < s.length && s[p] === ' ') p++
      if (p < s.length && (s[p] === ':' || s[p] === '=')) {
        p++
        while (p < s.length && s[p] === ' ') p++
        const valStart = p
        if (valStart < s.length) {
          let valEnd = scanQuotedSecretEnd(s, valStart)
          if (valEnd < 0) {
            const inJsonStr = isInsideDoubleQuotedLiteral(s, valStart)
            const schemeMatch = /^(?:Bearer|Basic|Digest|Token) +/i.exec(s.slice(valStart))
            const afterScheme = valStart + (schemeMatch ? schemeMatch[0].length : 0)
            const e = scanUnquotedSecretEnd(s, afterScheme, false, true, inJsonStr)
            if (e > afterScheme) {
              valEnd = e
            } else {
              const e2 = scanUnquotedSecretEnd(s, valStart, false, true, inJsonStr)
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

function replaceJsonSecretKeys(s: string): string {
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
    while (k < s.length && isIdentKeyChar(s[k], true)) k++
    if (
      k > keyStart &&
      k < s.length &&
      s[k] === '"' &&
      SENSITIVE_OBJECT_KEY_RE.test(s.slice(keyStart, k))
    ) {
      let p = k + 1
      while (p < s.length && s[p] === ' ') p++
      if (p < s.length && s[p] === ':') {
        p++
        while (p < s.length && s[p] === ' ') p++
        const valStart = p
        if (valStart < s.length) {
          let valEnd = scanQuotedSecretEnd(s, valStart)
          if (valEnd < 0) {
            valEnd = scanBalancedJsonContainerEnd(s, valStart)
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

function matchCliFlagValue(s: string, valStart: number, allowDoubleDash: boolean): number {
  if (valStart >= s.length) return -1
  const qEnd = scanQuotedSecretEnd(s, valStart)
  if (qEnd > valStart) return qEnd
  if (!allowDoubleDash && s.startsWith('--', valStart)) return -1
  const inJsonStr = isInsideDoubleQuotedLiteral(s, valStart)
  const e = scanUnquotedSecretEnd(s, valStart, true, false, inJsonStr)
  return e > valStart ? e : -1
}

function replaceCliSecretFlags(s: string): string {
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
      while (k < s.length && isIdentKeyChar(s[k], false)) k++
      if (k > nameStart && CLI_SECRET_KEY_RE.test(s.slice(nameStart, k))) {
        let p = k
        while (p < s.length && s[p] === ' ') p++
        if (p < s.length && s[p] === '=') {
          p++
          while (p < s.length && s[p] === ' ') p++
          const valEnd = matchCliFlagValue(s, p, true)
          if (valEnd > p) {
            out += `${s.slice(lastEmit, p)}[REDACTED]`
            i = valEnd
            lastEmit = i
            continue
          }
        } else if (p > k && p < s.length) {
          const valEnd = matchCliFlagValue(s, p, false)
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

function replaceUnquotedSecretAssignments(s: string): string {
  if (s.length < 5) return s
  let out = ''
  let lastEmit = 0
  let i = 0
  while (i < s.length) {
    if (isIdentKeyChar(s[i], true) && isWordBoundary(s, i)) {
      let k = i
      while (k < s.length && isIdentKeyChar(s[k], true)) k++
      if (SENSITIVE_OBJECT_KEY_RE.test(s.slice(i, k))) {
        let p = k
        while (p < s.length && s[p] === ' ') p++
        if (p < s.length && (s[p] === ':' || s[p] === '=')) {
          p++
          while (p < s.length && s[p] === ' ') p++
          const sepEnd = p
          if (sepEnd < s.length) {
            let valEnd = scanQuotedSecretEnd(s, sepEnd)
            if (valEnd < 0) {
              const inJsonStr = isInsideDoubleQuotedLiteral(s, sepEnd)
              const e = scanUnquotedSecretEnd(s, sepEnd, false, true, inJsonStr)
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

/**
 * Pure TypeScript sensitive text redactor covering home directories, URL credentials,
 * Authorization headers, JSON secret keys, CLI secret flags (with escaped quote/space handling),
 * unquoted secret assignments, bare credential prefixes (GitHub/OpenAI/AWS/Slack/JWT), emails,
 * and UTF-16 surrogate-safe truncation (`<= maxChars`, default 120).
 */
export function redactSensitiveText(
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

  cleaned = replaceAuthorization(cleaned)
  cleaned = cleaned.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  cleaned = replaceJsonSecretKeys(cleaned)
  cleaned = replaceCliSecretFlags(cleaned)
  cleaned = replaceUnquotedSecretAssignments(cleaned)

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
