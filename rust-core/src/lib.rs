//! Zero-dependency Rust -> WebAssembly core engine for Needs You Inbox.
//!
//! Accelerated with WebAssembly SIMD128 (`v128`) byte scanning, iterative
//! deep-JSON validation (with lossless per-line fallback spans when limits or
//! unpaired UTF-16 surrogates are encountered), escape-aware secret redaction,
//! and zero-alloc reusable thread-local buffers.

use std::alloc::{alloc as sys_alloc, dealloc as sys_dealloc, Layout};
use std::cell::RefCell;
use std::slice;

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
use core::arch::wasm32::{u8x16_bitmask, u8x16_eq, u8x16_lt, u8x16_splat, v128_load, v128_or};

const FNV_OFFSET_BASIS_64: u64 = 0xcbf29ce484222325;
const FNV_PRIME_64: u64 = 0x00000100000001b3;

pub const FORMAT_ANTIGRAVITY: u32 = 0;
pub const FORMAT_CLAUDE: u32 = 1;
pub const FORMAT_CODEX: u32 = 2;

pub const RECORD_KIND_STEP: u32 = 1;
pub const RECORD_KIND_SESSION_META: u32 = 2;
pub const RECORD_KIND_FALLBACK_LINE: u32 = 3;

pub const FLAG_HAS_TIMESTAMP_MS: u32 = 1 << 0;
pub const FLAG_HAS_THINKING_TOKENS: u32 = 1 << 1;
pub const FLAG_HAS_VISIBLE_OUTPUT_TOKENS: u32 = 1 << 2;
pub const FLAG_HAS_CUMULATIVE_TOTAL_TOKENS: u32 = 1 << 3;
pub const FLAG_HAS_RAW_TIMESTAMP_STR: u32 = 1 << 4;

const HEADER_BYTES: usize = 24;
const RECORD_BYTES: usize = 112;
/// Iterative container stack limit (zero WASM call-stack recursion); lines deeper than this
/// emit `RECORD_KIND_FALLBACK_LINE` so the JS bridge parses that single line with zero silent drops.
const MAX_JSON_DEPTH: usize = 2048;

struct RedactScratch {
    buf_a: String,
    buf_b: String,
    cached_raw_home: String,
    cached_trimmed_home: String,
    cached_escaped_home: String,
    cached_home_valid: bool,
}

impl RedactScratch {
    fn new() -> Self {
        Self {
            buf_a: String::with_capacity(2048),
            buf_b: String::with_capacity(2048),
            cached_raw_home: String::new(),
            cached_trimmed_home: String::new(),
            cached_escaped_home: String::new(),
            cached_home_valid: false,
        }
    }

    fn update_home(&mut self, raw_home: &str) {
        if self.cached_raw_home == raw_home
            && (!raw_home.is_empty() || self.cached_trimmed_home.is_empty())
        {
            return;
        }
        self.cached_raw_home.clear();
        self.cached_raw_home.push_str(raw_home);

        let trimmed = raw_home.trim_end_matches(|c| c == '/' || c == '\\');
        self.cached_trimmed_home.clear();
        self.cached_trimmed_home.push_str(trimmed);

        let utf16_len: usize = trimmed.chars().map(char::len_utf16).sum();
        self.cached_home_valid = utf16_len > 1;
        self.cached_escaped_home.clear();
        if self.cached_home_valid && trimmed.contains('\\') {
            self.cached_escaped_home
                .push_str(&trimmed.replace('\\', "\\\\"));
        }
    }
}

thread_local! {
    static RESULT_BUF: RefCell<Vec<u8>> = RefCell::new(Vec::with_capacity(32 * 1024));
    static REDACT_SCRATCH: RefCell<RedactScratch> = RefCell::new(RedactScratch::new());
}

#[no_mangle]
pub extern "C" fn alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return core::ptr::NonNull::<u8>::dangling().as_ptr();
    }
    let Ok(layout) = Layout::from_size_align(size, 16) else {
        return core::ptr::null_mut();
    };
    unsafe { sys_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, size: usize) {
    if size == 0 || ptr.is_null() {
        return;
    }
    let Ok(layout) = Layout::from_size_align(size, 16) else {
        return;
    };
    unsafe { sys_dealloc(ptr, layout) };
}

#[no_mangle]
pub extern "C" fn get_result_ptr() -> *const u8 {
    RESULT_BUF.with(|cell| cell.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn get_result_len() -> usize {
    RESULT_BUF.with(|cell| cell.borrow().len())
}

#[no_mangle]
pub extern "C" fn hash_snapshot_fnv1a64(ptr: *const u8, len: usize) -> u64 {
    let bytes = if len == 0 || ptr.is_null() {
        &[]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    hash_fnv1a64_slice(bytes)
}

#[inline]
pub fn hash_fnv1a64_slice(bytes: &[u8]) -> u64 {
    let mut hash = FNV_OFFSET_BASIS_64;
    let mut i = 0usize;
    let n = bytes.len();
    while i + 8 <= n {
        hash ^= bytes[i] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 1] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 2] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 3] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 4] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 5] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 6] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        hash ^= bytes[i + 7] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        i += 8;
    }
    while i < n {
        hash ^= bytes[i] as u64;
        hash = hash.wrapping_mul(FNV_PRIME_64);
        i += 1;
    }
    hash
}

#[no_mangle]
pub extern "C" fn redact_sensitive_text(
    text_ptr: *const u8,
    text_len: usize,
    home_ptr: *const u8,
    home_len: usize,
    max_chars: u32,
) -> usize {
    if text_len == 0 || text_ptr.is_null() {
        return RESULT_BUF.with(|cell| {
            cell.borrow_mut().clear();
            0
        });
    }
    let text_bytes = unsafe { slice::from_raw_parts(text_ptr, text_len) };
    let home_bytes = if home_len == 0 || home_ptr.is_null() {
        &[]
    } else {
        unsafe { slice::from_raw_parts(home_ptr, home_len) }
    };

    let raw_text = String::from_utf8_lossy(text_bytes);
    let raw_home = String::from_utf8_lossy(home_bytes);

    REDACT_SCRATCH.with(|scratch_cell| {
        let mut scratch = scratch_cell.borrow_mut();
        RESULT_BUF.with(|res_cell| {
            let mut res = res_cell.borrow_mut();
            res.clear();
            redact_with_scratch(&raw_text, &raw_home, max_chars as usize, &mut scratch, &mut res);
            res.len()
        })
    })
}

#[no_mangle]
pub extern "C" fn scan_jsonl_chunk(
    ptr: *const u8,
    len: usize,
    format: u32,
    flush_trailing: u32,
    initial_codex_last_total: f64,
) -> usize {
    let chunk = if len == 0 || ptr.is_null() {
        &[]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };

    RESULT_BUF.with(|cell| {
        let mut out = cell.borrow_mut();
        scan_jsonl_chunk_into(
            chunk,
            format,
            flush_trailing != 0,
            initial_codex_last_total,
            &mut out,
        );
        out.len()
    })
}

// ============================================================================
// SIMD128 / Fast Byte Scanning Primitives
// ============================================================================

#[inline]
fn find_byte_fast(haystack: &[u8], needle: u8) -> Option<usize> {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        let len = haystack.len();
        let ptr = haystack.as_ptr();
        let target = u8x16_splat(needle);
        let mut i = 0usize;
        while i + 16 <= len {
            let chunk = unsafe { v128_load(ptr.add(i) as *const _) };
            let mask = u8x16_bitmask(u8x16_eq(chunk, target));
            if mask != 0 {
                return Some(i + (mask.trailing_zeros() as usize));
            }
            i += 16;
        }
        while i < len {
            if unsafe { *ptr.add(i) } == needle {
                return Some(i);
            }
            i += 1;
        }
        None
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        haystack.iter().position(|&b| b == needle)
    }
}

#[inline]
fn rfind_byte_fast(haystack: &[u8], needle: u8) -> Option<usize> {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        let ptr = haystack.as_ptr();
        let target = u8x16_splat(needle);
        let mut end = haystack.len();
        while end >= 16 {
            let start = end - 16;
            let chunk = unsafe { v128_load(ptr.add(start) as *const _) };
            let mask = u8x16_bitmask(u8x16_eq(chunk, target)) as u32;
            if mask != 0 {
                let highest_bit = 31 - mask.leading_zeros() as usize;
                return Some(start + highest_bit);
            }
            end = start;
        }
        while end > 0 {
            end -= 1;
            if unsafe { *ptr.add(end) } == needle {
                return Some(end);
            }
        }
        None
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        haystack.iter().rposition(|&b| b == needle)
    }
}

#[inline]
fn contains_subslice_fast(haystack: &[u8], needle: &[u8]) -> bool {
    let nlen = needle.len();
    if nlen == 0 {
        return true;
    }
    if haystack.len() < nlen {
        return false;
    }
    if nlen == 1 {
        return find_byte_fast(haystack, needle[0]).is_some();
    }

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        let max_start = haystack.len() - nlen;
        let ptr = haystack.as_ptr();
        let first_vec = u8x16_splat(needle[0]);
        let last_off = nlen - 1;
        let last_vec = u8x16_splat(needle[last_off]);
        let mid = &needle[1..last_off];

        let mut i = 0usize;
        while i + 16 <= max_start + 1 {
            let v_first = unsafe { v128_load(ptr.add(i) as *const _) };
            let v_last = unsafe { v128_load(ptr.add(i + last_off) as *const _) };
            let eq_first = u8x16_eq(v_first, first_vec);
            let eq_last = u8x16_eq(v_last, last_vec);
            let mut mask = (u8x16_bitmask(eq_first) & u8x16_bitmask(eq_last)) as u32;
            while mask != 0 {
                let bit = mask.trailing_zeros() as usize;
                let pos = i + bit;
                if mid.is_empty() || &haystack[pos + 1..pos + last_off] == mid {
                    return true;
                }
                mask &= mask - 1;
            }
            i += 16;
        }
        while i <= max_start {
            if haystack[i] == needle[0]
                && haystack[i + last_off] == needle[last_off]
                && &haystack[i + 1..i + last_off] == mid
            {
                return true;
            }
            i += 1;
        }
        false
    }
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    {
        let first = needle[0];
        let last_off = nlen - 1;
        let last = needle[last_off];
        let max = haystack.len() - nlen;
        let mut i = 0;
        while i <= max {
            if haystack[i] == first
                && haystack[i + last_off] == last
                && &haystack[i..i + nlen] == needle
            {
                return true;
            }
            i += 1;
        }
        false
    }
}

#[inline]
fn advance_to_quote_escape_or_ctrl(b: &[u8], i: &mut usize) {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        let len = b.len();
        let ptr = b.as_ptr();
        let q_vec = u8x16_splat(b'"');
        let bs_vec = u8x16_splat(b'\\');
        let ctrl_vec = u8x16_splat(0x20);
        while *i + 16 <= len {
            let chunk = unsafe { v128_load(ptr.add(*i) as *const _) };
            let m_q = u8x16_eq(chunk, q_vec);
            let m_bs = u8x16_eq(chunk, bs_vec);
            let m_ctrl = u8x16_lt(chunk, ctrl_vec);
            let combined = v128_or(v128_or(m_q, m_bs), m_ctrl);
            let mask = u8x16_bitmask(combined);
            if mask != 0 {
                *i += mask.trailing_zeros() as usize;
                return;
            }
            *i += 16;
        }
    }
    while *i < b.len() {
        let c = b[*i];
        if c == b'"' || c == b'\\' || c < 0x20 {
            return;
        }
        *i += 1;
    }
}

// ============================================================================
// JSONL High-Speed Scanner Implementation
// ============================================================================

#[derive(Default)]
struct RawRecord {
    kind: u32,
    flags: u32,
    line_start: u32,
    line_end: u32,
    timestamp_ms: f64,
    uncached_input: f64,
    cache_write_input: f64,
    cache_read_input: f64,
    total_output: f64,
    thinking_tokens: f64,
    visible_output: f64,
    total_input: f64,
    cumulative_total: f64,
    dedup_key_off: u32,
    dedup_key_len: u32,
    model_off: u32,
    model_len: u32,
    raw_ts_off: u32,
    raw_ts_len: u32,
}

enum LineOutcome {
    Ignore,
    Record(RawRecord),
    /// Candidate line exceeded scanner limits or used constructs requiring JS `JSON.parse`
    /// (e.g. >2048 nesting depth or unpaired UTF-16 lone surrogate in an extracted key/ID).
    Fallback,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScanStatus {
    Ok,
    InvalidJson,
    NeedsFallback,
}

pub fn scan_jsonl_chunk_into(
    chunk: &[u8],
    format: u32,
    flush_trailing: bool,
    initial_codex_last_total: f64,
    out: &mut Vec<u8>,
) {
    out.clear();
    if chunk.is_empty() {
        out.reserve(HEADER_BYTES);
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&initial_codex_last_total.to_le_bytes());
        return;
    }

    let consumed_bytes = if flush_trailing {
        chunk.len()
    } else {
        match rfind_byte_fast(chunk, b'\n') {
            Some(pos) => pos + 1,
            None => 0,
        }
    };
    let trailing_partial_bytes = chunk.len() - consumed_bytes;

    let mut records: Vec<RawRecord> = Vec::new();
    let mut str_pool: Vec<u8> = Vec::new();
    let mut skip_stack: Vec<u8> = Vec::with_capacity(64);
    let mut scanned_lines: u32 = 0;
    let mut codex_last_total = initial_codex_last_total;
    let mut codex_latest_model: Option<String> = None;

    let active = &chunk[..consumed_bytes];
    let mut line_start = 0usize;

    while line_start < active.len() {
        let rel_nl = find_byte_fast(&active[line_start..], b'\n');
        let (raw_end, next_start) = match rel_nl {
            Some(off) => (line_start + off, line_start + off + 1),
            None => (active.len(), active.len()),
        };
        let line_end = if raw_end > line_start && active[raw_end - 1] == b'\r' {
            raw_end - 1
        } else {
            raw_end
        };
        scanned_lines = scanned_lines.saturating_add(1);

        let trimmed = trim_ascii_ws(&active[line_start..line_end]);
        if trimmed.len() >= 2 && trimmed[0] == b'{' && trimmed[trimmed.len() - 1] == b'}' {
            let outcome = match format {
                FORMAT_ANTIGRAVITY => {
                    if prefilter_antigravity(trimmed) || has_ascii_ident_unicode_escape(trimmed) {
                        parse_antigravity_line(
                            trimmed,
                            line_start as u32,
                            line_end as u32,
                            &mut str_pool,
                            &mut skip_stack,
                        )
                    } else {
                        LineOutcome::Ignore
                    }
                }
                FORMAT_CLAUDE => {
                    if contains_subslice_fast(trimmed, b"\"usage\"")
                        || has_ascii_ident_unicode_escape(trimmed)
                    {
                        parse_claude_line(
                            trimmed,
                            line_start as u32,
                            line_end as u32,
                            &mut str_pool,
                            &mut skip_stack,
                        )
                    } else {
                        LineOutcome::Ignore
                    }
                }
                FORMAT_CODEX => {
                    if contains_subslice_fast(trimmed, b"\"token_count\"")
                        || contains_subslice_fast(trimmed, b"\"session_meta\"")
                        || has_ascii_ident_unicode_escape(trimmed)
                    {
                        parse_codex_line(
                            trimmed,
                            line_start as u32,
                            line_end as u32,
                            &mut codex_last_total,
                            &mut codex_latest_model,
                            &mut str_pool,
                            &mut skip_stack,
                        )
                    } else {
                        LineOutcome::Ignore
                    }
                }
                _ => LineOutcome::Ignore,
            };

            match outcome {
                LineOutcome::Ignore => {}
                LineOutcome::Record(rec) => records.push(rec),
                LineOutcome::Fallback => records.push(RawRecord {
                    kind: RECORD_KIND_FALLBACK_LINE,
                    line_start: line_start as u32,
                    line_end: line_end as u32,
                    ..RawRecord::default()
                }),
            }
        }

        line_start = next_start;
    }

    let rec_count = records.len() as u32;
    let total_bytes = HEADER_BYTES + records.len() * RECORD_BYTES + str_pool.len();
    out.reserve(total_bytes);

    out.extend_from_slice(&(consumed_bytes as u32).to_le_bytes());
    out.extend_from_slice(&(trailing_partial_bytes as u32).to_le_bytes());
    out.extend_from_slice(&scanned_lines.to_le_bytes());
    out.extend_from_slice(&rec_count.to_le_bytes());
    out.extend_from_slice(&codex_last_total.to_le_bytes());

    for r in &records {
        out.extend_from_slice(&r.kind.to_le_bytes());
        out.extend_from_slice(&r.flags.to_le_bytes());
        out.extend_from_slice(&r.line_start.to_le_bytes());
        out.extend_from_slice(&r.line_end.to_le_bytes());
        out.extend_from_slice(&r.timestamp_ms.to_le_bytes());
        out.extend_from_slice(&r.uncached_input.to_le_bytes());
        out.extend_from_slice(&r.cache_write_input.to_le_bytes());
        out.extend_from_slice(&r.cache_read_input.to_le_bytes());
        out.extend_from_slice(&r.total_output.to_le_bytes());
        out.extend_from_slice(&r.thinking_tokens.to_le_bytes());
        out.extend_from_slice(&r.visible_output.to_le_bytes());
        out.extend_from_slice(&r.total_input.to_le_bytes());
        out.extend_from_slice(&r.cumulative_total.to_le_bytes());
        out.extend_from_slice(&r.dedup_key_off.to_le_bytes());
        out.extend_from_slice(&r.dedup_key_len.to_le_bytes());
        out.extend_from_slice(&r.model_off.to_le_bytes());
        out.extend_from_slice(&r.model_len.to_le_bytes());
        out.extend_from_slice(&r.raw_ts_off.to_le_bytes());
        out.extend_from_slice(&r.raw_ts_len.to_le_bytes());
    }

    out.extend_from_slice(&str_pool);
}

#[inline]
fn trim_ascii_ws(mut s: &[u8]) -> &[u8] {
    while let Some(&first) = s.first() {
        if first <= b' ' {
            s = &s[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = s.last() {
        if last <= b' ' {
            s = &s[..s.len() - 1];
        } else {
            break;
        }
    }
    s
}

#[inline]
fn prefilter_antigravity(line: &[u8]) -> bool {
    contains_subslice_fast(line, b"_tokens\"")
        || contains_subslice_fast(line, b"PLANNER_RESPONSE")
        || contains_subslice_fast(line, b"planner_response")
        || contains_subslice_fast(line, b"\"usage\"")
}

/// Detects `\u0020`..`\u007F` printable-ASCII JSON Unicode escapes (such as `"us\u0061ge"` or
/// `"token_\u0063ount"`) while ignoring `\u0000`..`\u001F` control escapes (such as ANSI `\u001b`
/// in terminal `tool_result` logs).
#[inline]
fn has_ascii_ident_unicode_escape(line: &[u8]) -> bool {
    if line.len() < 6 {
        return false;
    }
    let mut from = 0usize;
    while from + 6 <= line.len() {
        let Some(rel) = find_byte_fast(&line[from..line.len() - 5], b'\\') else {
            return false;
        };
        let pos = from + rel;
        if line[pos + 1] == b'u'
            && line[pos + 2] == b'0'
            && line[pos + 3] == b'0'
            && matches!(line[pos + 4], b'2'..=b'7')
            && line[pos + 5].is_ascii_hexdigit()
        {
            return true;
        }
        from = pos + 1;
    }
    false
}

fn push_pool_str(pool: &mut Vec<u8>, s: &str) -> (u32, u32) {
    if s.is_empty() {
        return (0, 0);
    }
    let off = pool.len() as u32;
    pool.extend_from_slice(s.as_bytes());
    (off, s.len() as u32)
}

#[derive(Clone)]
enum RawTimestamp {
    None,
    Num(f64),
    Str(String),
}

fn encode_timestamp(ts: &RawTimestamp, pool: &mut Vec<u8>) -> Option<(u32, f64, u32, u32)> {
    match ts {
        RawTimestamp::None => None,
        RawTimestamp::Num(v) => {
            if v.is_finite() && *v > 0.0 {
                Some((FLAG_HAS_TIMESTAMP_MS, *v, 0, 0))
            } else {
                None
            }
        }
        RawTimestamp::Str(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if let Some(ms) = parse_iso8601_utc_ms(trimmed) {
                if ms > 0.0 {
                    return Some((FLAG_HAS_TIMESTAMP_MS, ms, 0, 0));
                }
                return None;
            }
            let (off, len) = push_pool_str(pool, trimmed);
            Some((FLAG_HAS_RAW_TIMESTAMP_STR, 0.0, off, len))
        }
    }
}

#[inline]
fn to_positive_int(v: Option<f64>) -> f64 {
    match v {
        Some(n) if n.is_finite() && n >= 0.0 => (n + 0.5).floor(),
        _ => 0.0,
    }
}

// ============================================================================
// RFC 8259 SIMD-Accelerated Iterative JSON Parser Helpers
// ============================================================================

#[inline]
fn skip_json_ws(b: &[u8], i: &mut usize) {
    while *i < b.len() {
        match b[*i] {
            b' ' | b'\t' | b'\r' | b'\n' => *i += 1,
            _ => break,
        }
    }
}

enum CowBytes<'a> {
    Borrowed(&'a str),
    Owned(String),
}

impl<'a> CowBytes<'a> {
    #[inline]
    fn as_str(&self) -> &str {
        match self {
            CowBytes::Borrowed(s) => s,
            CowBytes::Owned(s) => s.as_str(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StrErr {
    InvalidJson,
    LoneSurrogate,
}

fn parse_hex4(b: &[u8], pos: usize) -> Option<u16> {
    if pos + 4 > b.len() {
        return None;
    }
    let mut val = 0u16;
    for k in 0..4 {
        let d = match b[pos + k] {
            c @ b'0'..=b'9' => (c - b'0') as u16,
            c @ b'a'..=b'f' => (c - b'a' + 10) as u16,
            c @ b'A'..=b'F' => (c - b'A' + 10) as u16,
            _ => return None,
        };
        val = (val << 4) | d;
    }
    Some(val)
}

fn parse_json_str<'a>(b: &'a [u8], i: &mut usize) -> Result<CowBytes<'a>, StrErr> {
    if *i >= b.len() || b[*i] != b'"' {
        return Err(StrErr::InvalidJson);
    }
    *i += 1;
    let start = *i;
    let mut has_escape = false;
    loop {
        advance_to_quote_escape_or_ctrl(b, i);
        if *i >= b.len() {
            return Err(StrErr::InvalidJson);
        }
        let c = b[*i];
        if c == b'"' {
            let end = *i;
            *i += 1;
            if !has_escape {
                let s = core::str::from_utf8(&b[start..end]).map_err(|_| StrErr::InvalidJson)?;
                return Ok(CowBytes::Borrowed(s));
            } else {
                return unescape_json_slice(&b[start..end]).map(CowBytes::Owned);
            }
        }
        if c < 0x20 {
            return Err(StrErr::InvalidJson);
        }
        has_escape = true;
        *i += 1;
        if *i >= b.len() {
            return Err(StrErr::InvalidJson);
        }
        match b[*i] {
            b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {
                *i += 1;
            }
            b'u' => {
                *i += 1;
                parse_hex4(b, *i).ok_or(StrErr::InvalidJson)?;
                *i += 4;
            }
            _ => return Err(StrErr::InvalidJson),
        }
    }
}

fn unescape_json_slice(raw: &[u8]) -> Result<String, StrErr> {
    let mut out = String::with_capacity(raw.len());
    let mut idx = 0usize;
    while idx < raw.len() {
        if raw[idx] != b'\\' {
            let next_esc = find_byte_fast(&raw[idx..], b'\\')
                .map(|p| idx + p)
                .unwrap_or(raw.len());
            let chunk_str =
                core::str::from_utf8(&raw[idx..next_esc]).map_err(|_| StrErr::InvalidJson)?;
            out.push_str(chunk_str);
            idx = next_esc;
        } else {
            idx += 1;
            match raw[idx] {
                b'"' => {
                    out.push('"');
                    idx += 1;
                }
                b'\\' => {
                    out.push('\\');
                    idx += 1;
                }
                b'/' => {
                    out.push('/');
                    idx += 1;
                }
                b'b' => {
                    out.push('\u{0008}');
                    idx += 1;
                }
                b'f' => {
                    out.push('\u{000c}');
                    idx += 1;
                }
                b'n' => {
                    out.push('\n');
                    idx += 1;
                }
                b'r' => {
                    out.push('\r');
                    idx += 1;
                }
                b't' => {
                    out.push('\t');
                    idx += 1;
                }
                b'u' => {
                    idx += 1;
                    let u1 = parse_hex4(raw, idx).ok_or(StrErr::InvalidJson)?;
                    idx += 4;
                    if (0xD800..=0xDBFF).contains(&u1) {
                        if idx + 6 <= raw.len() && raw[idx] == b'\\' && raw[idx + 1] == b'u' {
                            if let Some(u2) = parse_hex4(raw, idx + 2) {
                                if (0xDC00..=0xDFFF).contains(&u2) {
                                    idx += 6;
                                    let cp = 0x10000
                                        + (((u1 - 0xD800) as u32) << 10)
                                        + ((u2 - 0xDC00) as u32);
                                    let ch = char::from_u32(cp).ok_or(StrErr::InvalidJson)?;
                                    out.push(ch);
                                    continue;
                                }
                            }
                        }
                        // Unpaired high surrogate in extracted string/key -> delegate line to JS JSON.parse
                        // so UTF-16 code units are preserved losslessly without U+FFFD collision!
                        return Err(StrErr::LoneSurrogate);
                    } else if (0xDC00..=0xDFFF).contains(&u1) {
                        // Unpaired low surrogate in extracted string/key -> delegate line to JS JSON.parse
                        return Err(StrErr::LoneSurrogate);
                    } else {
                        let ch = char::from_u32(u1 as u32).ok_or(StrErr::InvalidJson)?;
                        out.push(ch);
                    }
                }
                _ => return Err(StrErr::InvalidJson),
            }
        }
    }
    Ok(out)
}

#[inline]
fn skip_json_string_fast(b: &[u8], i: &mut usize) -> bool {
    if *i >= b.len() || b[*i] != b'"' {
        return false;
    }
    *i += 1;
    let start = *i;
    loop {
        advance_to_quote_escape_or_ctrl(b, i);
        if *i >= b.len() {
            return false;
        }
        let c = b[*i];
        if c == b'"' {
            let valid_utf8 = core::str::from_utf8(&b[start..*i]).is_ok();
            *i += 1;
            return valid_utf8;
        }
        if c < 0x20 {
            return false;
        }
        *i += 1;
        if *i >= b.len() {
            return false;
        }
        match b[*i] {
            b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => *i += 1,
            b'u' => {
                *i += 1;
                if parse_hex4(b, *i).is_none() {
                    return false;
                }
                *i += 4;
            }
            _ => return false,
        }
    }
}

fn scan_json_number_end(b: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    if i < b.len() && b[i] == b'-' {
        i += 1;
    }
    if i >= b.len() {
        return None;
    }
    if b[i] == b'0' {
        i += 1;
    } else if b[i].is_ascii_digit() {
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    } else {
        return None;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        if i >= b.len() || !b[i].is_ascii_digit() {
            return None;
        }
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        if i >= b.len() || !b[i].is_ascii_digit() {
            return None;
        }
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    Some(i)
}

fn parse_json_num(b: &[u8], i: &mut usize) -> Option<f64> {
    let end = scan_json_number_end(b, *i)?;
    let slice = &b[*i..end];
    if slice.len() <= 15 && slice.iter().all(|&c| c.is_ascii_digit()) {
        let mut acc = 0u64;
        for &c in slice {
            acc = acc * 10 + (c - b'0') as u64;
        }
        *i = end;
        return Some(acc as f64);
    }
    let s = core::str::from_utf8(slice).ok()?;
    let val = s.parse::<f64>().ok()?;
    *i = end;
    Some(val)
}

/// 100% iterative RFC 8259 JSON value skipper using a reusable heap stack (`frames`).
/// Never recurses on the WASM call stack; handles nesting up to `MAX_JSON_DEPTH` (2,048)
/// natively and returns `ScanStatus::NeedsFallback` if exceeded so zero valid lines are ever dropped.
fn skip_json_value_iter(b: &[u8], i: &mut usize, frames: &mut Vec<u8>) -> ScanStatus {
    frames.clear();

    'expect_value: loop {
        skip_json_ws(b, i);
        if *i >= b.len() {
            return ScanStatus::InvalidJson;
        }
        match b[*i] {
            b'"' => {
                if !skip_json_string_fast(b, i) {
                    return ScanStatus::InvalidJson;
                }
            }
            b'{' => {
                *i += 1;
                skip_json_ws(b, i);
                if *i >= b.len() {
                    return ScanStatus::InvalidJson;
                }
                if b[*i] != b'}' {
                    if frames.len() >= MAX_JSON_DEPTH {
                        return ScanStatus::NeedsFallback;
                    }
                    if !skip_json_string_fast(b, i) {
                        return ScanStatus::InvalidJson;
                    }
                    skip_json_ws(b, i);
                    if *i >= b.len() || b[*i] != b':' {
                        return ScanStatus::InvalidJson;
                    }
                    *i += 1;
                    frames.push(b'}');
                    continue 'expect_value;
                }
                *i += 1;
            }
            b'[' => {
                *i += 1;
                skip_json_ws(b, i);
                if *i >= b.len() {
                    return ScanStatus::InvalidJson;
                }
                if b[*i] != b']' {
                    if frames.len() >= MAX_JSON_DEPTH {
                        return ScanStatus::NeedsFallback;
                    }
                    frames.push(b']');
                    continue 'expect_value;
                }
                *i += 1;
            }
            b't' => {
                if b[*i..].starts_with(b"true") {
                    *i += 4;
                } else {
                    return ScanStatus::InvalidJson;
                }
            }
            b'f' => {
                if b[*i..].starts_with(b"false") {
                    *i += 5;
                } else {
                    return ScanStatus::InvalidJson;
                }
            }
            b'n' => {
                if b[*i..].starts_with(b"null") {
                    *i += 4;
                } else {
                    return ScanStatus::InvalidJson;
                }
            }
            b'-' | b'0'..=b'9' => {
                if let Some(end) = scan_json_number_end(b, *i) {
                    *i = end;
                } else {
                    return ScanStatus::InvalidJson;
                }
            }
            _ => return ScanStatus::InvalidJson,
        }

        // Unwind any completed enclosing arrays / objects
        loop {
            let Some(&closing) = frames.last() else {
                return ScanStatus::Ok;
            };
            skip_json_ws(b, i);
            if *i >= b.len() {
                return ScanStatus::InvalidJson;
            }
            let next_byte = b[*i];
            if next_byte == closing {
                *i += 1;
                frames.pop();
                continue;
            }
            if next_byte == b',' {
                *i += 1;
                if closing == b'}' {
                    skip_json_ws(b, i);
                    if !skip_json_string_fast(b, i) {
                        return ScanStatus::InvalidJson;
                    }
                    skip_json_ws(b, i);
                    if *i >= b.len() || b[*i] != b':' {
                        return ScanStatus::InvalidJson;
                    }
                    *i += 1;
                }
                continue 'expect_value;
            }
            return ScanStatus::InvalidJson;
        }
    }
}

fn parse_optional_str_field(
    b: &[u8],
    i: &mut usize,
    frames: &mut Vec<u8>,
) -> Result<Option<String>, ScanStatus> {
    skip_json_ws(b, i);
    if *i >= b.len() {
        return Err(ScanStatus::InvalidJson);
    }
    if b[*i] == b'"' {
        match parse_json_str(b, i) {
            Ok(s) => Ok(Some(s.as_str().to_owned())),
            Err(StrErr::LoneSurrogate) => Err(ScanStatus::NeedsFallback),
            Err(StrErr::InvalidJson) => Err(ScanStatus::InvalidJson),
        }
    } else {
        match skip_json_value_iter(b, i, frames) {
            ScanStatus::Ok => Ok(None),
            err => Err(err),
        }
    }
}

fn parse_optional_num_field(
    b: &[u8],
    i: &mut usize,
    frames: &mut Vec<u8>,
) -> Result<Option<f64>, ScanStatus> {
    skip_json_ws(b, i);
    if *i >= b.len() {
        return Err(ScanStatus::InvalidJson);
    }
    if b[*i] == b'-' || b[*i].is_ascii_digit() {
        match parse_json_num(b, i) {
            Some(v) => Ok(Some(v)),
            None => Err(ScanStatus::InvalidJson),
        }
    } else {
        match skip_json_value_iter(b, i, frames) {
            ScanStatus::Ok => Ok(None),
            err => Err(err),
        }
    }
}

fn parse_timestamp_field(
    b: &[u8],
    i: &mut usize,
    frames: &mut Vec<u8>,
) -> Result<RawTimestamp, ScanStatus> {
    skip_json_ws(b, i);
    if *i >= b.len() {
        return Err(ScanStatus::InvalidJson);
    }
    if b[*i] == b'"' {
        match parse_json_str(b, i) {
            Ok(s) => Ok(RawTimestamp::Str(s.as_str().to_owned())),
            Err(StrErr::LoneSurrogate) => Err(ScanStatus::NeedsFallback),
            Err(StrErr::InvalidJson) => Err(ScanStatus::InvalidJson),
        }
    } else if b[*i] == b'-' || b[*i].is_ascii_digit() {
        match parse_json_num(b, i) {
            Some(v) => Ok(RawTimestamp::Num(v)),
            None => Err(ScanStatus::InvalidJson),
        }
    } else {
        match skip_json_value_iter(b, i, frames) {
            ScanStatus::Ok => Ok(RawTimestamp::None),
            err => Err(err),
        }
    }
}

fn walk_json_object<F>(b: &[u8], i: &mut usize, mut on_field: F) -> ScanStatus
where
    F: FnMut(&str, &[u8], &mut usize) -> ScanStatus,
{
    skip_json_ws(b, i);
    if *i >= b.len() || b[*i] != b'{' {
        return ScanStatus::InvalidJson;
    }
    *i += 1;
    skip_json_ws(b, i);
    if *i < b.len() && b[*i] == b'}' {
        *i += 1;
        return ScanStatus::Ok;
    }
    loop {
        skip_json_ws(b, i);
        let key = match parse_json_str(b, i) {
            Ok(k) => k,
            Err(StrErr::LoneSurrogate) => return ScanStatus::NeedsFallback,
            Err(StrErr::InvalidJson) => return ScanStatus::InvalidJson,
        };
        skip_json_ws(b, i);
        if *i >= b.len() || b[*i] != b':' {
            return ScanStatus::InvalidJson;
        }
        *i += 1;
        skip_json_ws(b, i);
        let st = on_field(key.as_str(), b, i);
        if st != ScanStatus::Ok {
            return st;
        }
        skip_json_ws(b, i);
        if *i >= b.len() {
            return ScanStatus::InvalidJson;
        }
        match b[*i] {
            b',' => *i += 1,
            b'}' => {
                *i += 1;
                return ScanStatus::Ok;
            }
            _ => return ScanStatus::InvalidJson,
        }
    }
}

macro_rules! assign_or_return_status {
    ($dst:expr, $res:expr) => {
        match $res {
            Ok(v) => {
                $dst = v;
                ScanStatus::Ok
            }
            Err(st) => st,
        }
    };
}

// ============================================================================
// Format 0: Antigravity Transcript JSONL
// ============================================================================

#[derive(Default)]
struct AgyUsageFields {
    present: bool,
    input_tokens: Option<f64>,
    cache_read_tokens: Option<f64>,
    cache_read_input_tokens: Option<f64>,
    cache_write_tokens: Option<f64>,
    cache_creation_input_tokens: Option<f64>,
    output_tokens: Option<f64>,
    thinking_tokens: Option<f64>,
}

fn parse_antigravity_line(
    line: &[u8],
    line_start: u32,
    line_end: u32,
    pool: &mut Vec<u8>,
    frames: &mut Vec<u8>,
) -> LineOutcome {
    let mut rec_type: Option<String> = None;
    let mut top = AgyUsageFields::default();
    let mut nested = AgyUsageFields::default();
    let mut model: Option<String> = None;
    let mut step_index: Option<f64> = None;
    let mut created_at = RawTimestamp::None;
    let mut timestamp = RawTimestamp::None;
    let mut completed_at = RawTimestamp::None;

    let mut i = 0usize;
    let status = walk_json_object(line, &mut i, |key, b, idx| match key {
        "type" => assign_or_return_status!(rec_type, parse_optional_str_field(b, idx, frames)),
        "input_tokens" => {
            assign_or_return_status!(top.input_tokens, parse_optional_num_field(b, idx, frames))
        }
        "cache_read_tokens" => assign_or_return_status!(
            top.cache_read_tokens,
            parse_optional_num_field(b, idx, frames)
        ),
        "cache_read_input_tokens" => assign_or_return_status!(
            top.cache_read_input_tokens,
            parse_optional_num_field(b, idx, frames)
        ),
        "cache_write_tokens" => assign_or_return_status!(
            top.cache_write_tokens,
            parse_optional_num_field(b, idx, frames)
        ),
        "cache_creation_input_tokens" => assign_or_return_status!(
            top.cache_creation_input_tokens,
            parse_optional_num_field(b, idx, frames)
        ),
        "output_tokens" => {
            assign_or_return_status!(top.output_tokens, parse_optional_num_field(b, idx, frames))
        }
        "thinking_tokens" => assign_or_return_status!(
            top.thinking_tokens,
            parse_optional_num_field(b, idx, frames)
        ),
        "model" => assign_or_return_status!(model, parse_optional_str_field(b, idx, frames)),
        "step_index" => {
            assign_or_return_status!(step_index, parse_optional_num_field(b, idx, frames))
        }
        "created_at" => {
            assign_or_return_status!(created_at, parse_timestamp_field(b, idx, frames))
        }
        "timestamp" => assign_or_return_status!(timestamp, parse_timestamp_field(b, idx, frames)),
        "completed_at" => {
            assign_or_return_status!(completed_at, parse_timestamp_field(b, idx, frames))
        }
        "usage" => {
            skip_json_ws(b, idx);
            if *idx < b.len() && b[*idx] == b'{' {
                nested = AgyUsageFields {
                    present: true,
                    ..AgyUsageFields::default()
                };
                walk_json_object(b, idx, |ukey, ub, uidx| match ukey {
                    "input_tokens" => assign_or_return_status!(
                        nested.input_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    "cache_read_tokens" => assign_or_return_status!(
                        nested.cache_read_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    "cache_read_input_tokens" => assign_or_return_status!(
                        nested.cache_read_input_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    "cache_write_tokens" => assign_or_return_status!(
                        nested.cache_write_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    "cache_creation_input_tokens" => assign_or_return_status!(
                        nested.cache_creation_input_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    "output_tokens" => assign_or_return_status!(
                        nested.output_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    "thinking_tokens" => assign_or_return_status!(
                        nested.thinking_tokens,
                        parse_optional_num_field(ub, uidx, frames)
                    ),
                    _ => skip_json_value_iter(ub, uidx, frames),
                })
            } else {
                nested = AgyUsageFields::default();
                skip_json_value_iter(b, idx, frames)
            }
        }
        _ => skip_json_value_iter(b, idx, frames),
    });

    match status {
        ScanStatus::NeedsFallback => return LineOutcome::Fallback,
        ScanStatus::InvalidJson => return LineOutcome::Ignore,
        ScanStatus::Ok => {}
    }
    skip_json_ws(line, &mut i);
    if i != line.len() {
        return LineOutcome::Ignore;
    }

    let is_planner_response = rec_type
        .as_deref()
        .map(|s| s.trim().eq_ignore_ascii_case("PLANNER_RESPONSE"))
        .unwrap_or(false);

    let has_explicit_token_fields = top.input_tokens.is_some()
        || top.cache_read_tokens.is_some()
        || top.output_tokens.is_some()
        || (nested.present
            && (nested.input_tokens.is_some()
                || nested.cache_read_tokens.is_some()
                || nested.cache_read_input_tokens.is_some()));

    if !is_planner_response && !has_explicit_token_fields {
        return LineOutcome::Ignore;
    }

    let uncached = to_positive_int(top.input_tokens.or(if nested.present {
        nested.input_tokens
    } else {
        None
    }));
    let cache_read = to_positive_int(
        top.cache_read_tokens
            .or(top.cache_read_input_tokens)
            .or(if nested.present {
                nested.cache_read_tokens.or(nested.cache_read_input_tokens)
            } else {
                None
            }),
    );
    let cache_write = to_positive_int(
        top.cache_write_tokens
            .or(top.cache_creation_input_tokens)
            .or(if nested.present {
                nested
                    .cache_write_tokens
                    .or(nested.cache_creation_input_tokens)
            } else {
                None
            }),
    );
    let total_output = to_positive_int(top.output_tokens.or(if nested.present {
        nested.output_tokens
    } else {
        None
    }));
    let total_input = uncached + cache_write + cache_read;

    if total_input <= 0.0 && total_output <= 0.0 {
        return LineOutcome::Ignore;
    }

    let mut flags = 0u32;
    let raw_thinking = top.thinking_tokens.or(if nested.present {
        nested.thinking_tokens
    } else {
        None
    });
    let thinking_tokens = match raw_thinking {
        Some(n) if n.is_finite() && n >= 0.0 => {
            flags |= FLAG_HAS_THINKING_TOKENS;
            (n + 0.5).floor()
        }
        _ => 0.0,
    };
    let visible_output =
        if (flags & FLAG_HAS_THINKING_TOKENS) != 0 && total_output >= thinking_tokens {
            flags |= FLAG_HAS_VISIBLE_OUTPUT_TOKENS;
            total_output - thinking_tokens
        } else {
            0.0
        };

    let (ts_flag, ts_ms, raw_ts_off, raw_ts_len) = encode_timestamp(&created_at, pool)
        .or_else(|| encode_timestamp(&timestamp, pool))
        .or_else(|| encode_timestamp(&completed_at, pool))
        .unwrap_or((0, 0.0, 0, 0));
    flags |= ts_flag;

    let (dedup_key_off, dedup_key_len) = match step_index {
        Some(idx) if idx.is_finite() => {
            let key = format!("step:{}", format_js_number(idx));
            push_pool_str(pool, &key)
        }
        _ => (0, 0),
    };

    let (model_off, model_len) = match model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => push_pool_str(pool, m),
        None => (0, 0),
    };

    LineOutcome::Record(RawRecord {
        kind: RECORD_KIND_STEP,
        flags,
        line_start,
        line_end,
        timestamp_ms: ts_ms,
        uncached_input: uncached,
        cache_write_input: cache_write,
        cache_read_input: cache_read,
        total_output,
        thinking_tokens,
        visible_output,
        total_input,
        cumulative_total: 0.0,
        dedup_key_off,
        dedup_key_len,
        model_off,
        model_len,
        raw_ts_off,
        raw_ts_len,
    })
}

fn format_js_number(n: f64) -> String {
    if n.fract() == 0.0 && n >= (i64::MIN as f64) && n <= (i64::MAX as f64) {
        if n == 0.0 {
            "0".to_owned()
        } else {
            format!("{}", n as i64)
        }
    } else {
        format!("{}", n)
    }
}

// ============================================================================
// Format 1: Claude Code JSONL
// ============================================================================

fn parse_claude_line(
    line: &[u8],
    line_start: u32,
    line_end: u32,
    pool: &mut Vec<u8>,
    frames: &mut Vec<u8>,
) -> LineOutcome {
    let mut top_timestamp = RawTimestamp::None;
    let mut requested_model: Option<String> = None;

    let mut msg_present = false;
    let mut msg_id: Option<String> = None;
    let mut msg_model: Option<String> = None;
    let mut msg_timestamp = RawTimestamp::None;

    let mut usage_present = false;
    let mut input_tokens: Option<f64> = None;
    let mut cache_creation_tokens: Option<f64> = None;
    let mut cache_read_tokens: Option<f64> = None;
    let mut output_tokens: Option<f64> = None;
    let mut details_present = false;
    let mut thinking_tokens_opt: Option<f64> = None;

    let mut i = 0usize;
    let status = walk_json_object(line, &mut i, |key, b, idx| match key {
        "timestamp" => {
            assign_or_return_status!(top_timestamp, parse_timestamp_field(b, idx, frames))
        }
        "requestedModel" => assign_or_return_status!(
            requested_model,
            parse_optional_str_field(b, idx, frames)
        ),
        "message" => {
            skip_json_ws(b, idx);
            if *idx < b.len() && b[*idx] == b'{' {
                msg_present = true;
                msg_id = None;
                msg_model = None;
                msg_timestamp = RawTimestamp::None;
                usage_present = false;
                walk_json_object(b, idx, |mkey, mb, midx| match mkey {
                    "id" => {
                        assign_or_return_status!(msg_id, parse_optional_str_field(mb, midx, frames))
                    }
                    "model" => assign_or_return_status!(
                        msg_model,
                        parse_optional_str_field(mb, midx, frames)
                    ),
                    "timestamp" => assign_or_return_status!(
                        msg_timestamp,
                        parse_timestamp_field(mb, midx, frames)
                    ),
                    "usage" => {
                        skip_json_ws(mb, midx);
                        if *midx < mb.len() && mb[*midx] == b'{' {
                            usage_present = true;
                            input_tokens = None;
                            cache_creation_tokens = None;
                            cache_read_tokens = None;
                            output_tokens = None;
                            details_present = false;
                            thinking_tokens_opt = None;
                            walk_json_object(mb, midx, |ukey, ub, uidx| match ukey {
                                "input_tokens" => assign_or_return_status!(
                                    input_tokens,
                                    parse_optional_num_field(ub, uidx, frames)
                                ),
                                "cache_creation_input_tokens" => assign_or_return_status!(
                                    cache_creation_tokens,
                                    parse_optional_num_field(ub, uidx, frames)
                                ),
                                "cache_read_input_tokens" => assign_or_return_status!(
                                    cache_read_tokens,
                                    parse_optional_num_field(ub, uidx, frames)
                                ),
                                "output_tokens" => assign_or_return_status!(
                                    output_tokens,
                                    parse_optional_num_field(ub, uidx, frames)
                                ),
                                "output_tokens_details" => {
                                    skip_json_ws(ub, uidx);
                                    if *uidx < ub.len() && ub[*uidx] == b'{' {
                                        details_present = true;
                                        thinking_tokens_opt = None;
                                        walk_json_object(ub, uidx, |dkey, db, didx| match dkey {
                                            "thinking_tokens" => assign_or_return_status!(
                                                thinking_tokens_opt,
                                                parse_optional_num_field(db, didx, frames)
                                            ),
                                            _ => skip_json_value_iter(db, didx, frames),
                                        })
                                    } else {
                                        details_present = false;
                                        thinking_tokens_opt = None;
                                        skip_json_value_iter(ub, uidx, frames)
                                    }
                                }
                                _ => skip_json_value_iter(ub, uidx, frames),
                            })
                        } else {
                            usage_present = false;
                            skip_json_value_iter(mb, midx, frames)
                        }
                    }
                    _ => skip_json_value_iter(mb, midx, frames),
                })
            } else {
                msg_present = false;
                usage_present = false;
                skip_json_value_iter(b, idx, frames)
            }
        }
        _ => skip_json_value_iter(b, idx, frames),
    });

    match status {
        ScanStatus::NeedsFallback => return LineOutcome::Fallback,
        ScanStatus::InvalidJson => return LineOutcome::Ignore,
        ScanStatus::Ok => {}
    }
    skip_json_ws(line, &mut i);
    if i != line.len() || !msg_present || !usage_present {
        return LineOutcome::Ignore;
    }

    let uncached = to_positive_int(input_tokens);
    let cache_write = to_positive_int(cache_creation_tokens);
    let cache_read = to_positive_int(cache_read_tokens);
    let total_output = to_positive_int(output_tokens);
    let (thinking, visible, mut flags) = if details_present {
        match thinking_tokens_opt {
            Some(v) if v.is_finite() && v >= 0.0 => {
                let t = (v + 0.5).floor();
                let vis = (total_output - t).max(0.0);
                (t, vis, FLAG_HAS_THINKING_TOKENS | FLAG_HAS_VISIBLE_OUTPUT_TOKENS)
            }
            _ => (0.0, 0.0, 0u32),
        }
    } else {
        (0.0, 0.0, 0u32)
    };
    let total_input = uncached + cache_write + cache_read;

    if total_input <= 0.0 && total_output <= 0.0 {
        return LineOutcome::Ignore;
    }

    let chosen_ts = match &top_timestamp {
        RawTimestamp::None => &msg_timestamp,
        _ => &top_timestamp,
    };
    let (ts_flag, ts_ms, raw_ts_off, raw_ts_len) =
        encode_timestamp(chosen_ts, pool).unwrap_or((0, 0.0, 0, 0));
    flags |= ts_flag;

    let chosen_model = msg_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            requested_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let (model_off, model_len) = match chosen_model {
        Some(m) => push_pool_str(pool, m),
        None => (0, 0),
    };

    let (dedup_key_off, dedup_key_len) =
        match msg_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(id) => {
                let key = format!("id:{}", id);
                push_pool_str(pool, &key)
            }
            None => (0, 0),
        };

    LineOutcome::Record(RawRecord {
        kind: RECORD_KIND_STEP,
        flags,
        line_start,
        line_end,
        timestamp_ms: ts_ms,
        uncached_input: uncached,
        cache_write_input: cache_write,
        cache_read_input: cache_read,
        total_output,
        thinking_tokens: thinking,
        visible_output: visible,
        total_input,
        cumulative_total: 0.0,
        dedup_key_off,
        dedup_key_len,
        model_off,
        model_len,
        raw_ts_off,
        raw_ts_len,
    })
}

// ============================================================================
// Format 2: Codex JSONL
// ============================================================================

fn parse_codex_line(
    line: &[u8],
    line_start: u32,
    line_end: u32,
    last_total_tokens: &mut f64,
    latest_model: &mut Option<String>,
    pool: &mut Vec<u8>,
    frames: &mut Vec<u8>,
) -> LineOutcome {
    let mut top_type: Option<String> = None;
    let mut top_timestamp = RawTimestamp::None;

    let mut payload_present = false;
    let mut payload_type: Option<String> = None;
    let mut payload_id: Option<String> = None;
    let mut payload_model: Option<String> = None;

    let mut info_present = false;
    let mut info_model: Option<String> = None;

    let mut total_usage_present = false;
    let mut cumulative_total_opt: Option<f64> = None;

    let mut last_usage_present = false;
    let mut raw_input_opt: Option<f64> = None;
    let mut cached_input_opt: Option<f64> = None;
    let mut cache_write_opt: Option<f64> = None;
    let mut output_opt: Option<f64> = None;
    let mut reasoning_opt: Option<f64> = None;

    let mut i = 0usize;
    let status = walk_json_object(line, &mut i, |key, b, idx| match key {
        "type" => assign_or_return_status!(top_type, parse_optional_str_field(b, idx, frames)),
        "timestamp" => {
            assign_or_return_status!(top_timestamp, parse_timestamp_field(b, idx, frames))
        }
        "payload" => {
            skip_json_ws(b, idx);
            if *idx < b.len() && b[*idx] == b'{' {
                payload_present = true;
                payload_type = None;
                payload_id = None;
                payload_model = None;
                info_present = false;
                last_usage_present = false;
                walk_json_object(b, idx, |pkey, pb, pidx| match pkey {
                    "type" => assign_or_return_status!(
                        payload_type,
                        parse_optional_str_field(pb, pidx, frames)
                    ),
                    "id" => assign_or_return_status!(
                        payload_id,
                        parse_optional_str_field(pb, pidx, frames)
                    ),
                    "model" => assign_or_return_status!(
                        payload_model,
                        parse_optional_str_field(pb, pidx, frames)
                    ),
                    "info" => {
                        skip_json_ws(pb, pidx);
                        if *pidx < pb.len() && pb[*pidx] == b'{' {
                            info_present = true;
                            info_model = None;
                            total_usage_present = false;
                            cumulative_total_opt = None;
                            last_usage_present = false;
                            walk_json_object(pb, pidx, |ikey, ib, iidx| match ikey {
                                "model" => assign_or_return_status!(
                                    info_model,
                                    parse_optional_str_field(ib, iidx, frames)
                                ),
                                "total_token_usage" => {
                                    skip_json_ws(ib, iidx);
                                    if *iidx < ib.len() && ib[*iidx] == b'{' {
                                        total_usage_present = true;
                                        cumulative_total_opt = None;
                                        walk_json_object(ib, iidx, |tkey, tb, tidx| match tkey {
                                            "total_tokens" => assign_or_return_status!(
                                                cumulative_total_opt,
                                                parse_optional_num_field(tb, tidx, frames)
                                            ),
                                            _ => skip_json_value_iter(tb, tidx, frames),
                                        })
                                    } else {
                                        total_usage_present = false;
                                        cumulative_total_opt = None;
                                        skip_json_value_iter(ib, iidx, frames)
                                    }
                                }
                                "last_token_usage" => {
                                    skip_json_ws(ib, iidx);
                                    if *iidx < ib.len() && ib[*iidx] == b'{' {
                                        last_usage_present = true;
                                        raw_input_opt = None;
                                        cached_input_opt = None;
                                        cache_write_opt = None;
                                        output_opt = None;
                                        reasoning_opt = None;
                                        walk_json_object(ib, iidx, |lkey, lb, lidx| match lkey {
                                            "input_tokens" => assign_or_return_status!(
                                                raw_input_opt,
                                                parse_optional_num_field(lb, lidx, frames)
                                            ),
                                            "cached_input_tokens" => assign_or_return_status!(
                                                cached_input_opt,
                                                parse_optional_num_field(lb, lidx, frames)
                                            ),
                                            "cache_write_input_tokens" => assign_or_return_status!(
                                                cache_write_opt,
                                                parse_optional_num_field(lb, lidx, frames)
                                            ),
                                            "output_tokens" => assign_or_return_status!(
                                                output_opt,
                                                parse_optional_num_field(lb, lidx, frames)
                                            ),
                                            "reasoning_output_tokens" => assign_or_return_status!(
                                                reasoning_opt,
                                                parse_optional_num_field(lb, lidx, frames)
                                            ),
                                            _ => skip_json_value_iter(lb, lidx, frames),
                                        })
                                    } else {
                                        last_usage_present = false;
                                        skip_json_value_iter(ib, iidx, frames)
                                    }
                                }
                                _ => skip_json_value_iter(ib, iidx, frames),
                            })
                        } else {
                            info_present = false;
                            last_usage_present = false;
                            skip_json_value_iter(pb, pidx, frames)
                        }
                    }
                    _ => skip_json_value_iter(pb, pidx, frames),
                })
            } else {
                payload_present = false;
                skip_json_value_iter(b, idx, frames)
            }
        }
        _ => skip_json_value_iter(b, idx, frames),
    });

    match status {
        ScanStatus::NeedsFallback => return LineOutcome::Fallback,
        ScanStatus::InvalidJson => return LineOutcome::Ignore,
        ScanStatus::Ok => {}
    }
    skip_json_ws(line, &mut i);
    if i != line.len() || !payload_present {
        return LineOutcome::Ignore;
    }

    if top_type.as_deref() == Some("session_meta") {
        let meta_id = payload_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let meta_model = payload_model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(m) = meta_model {
            *latest_model = Some(m.to_owned());
        }
        let (dedup_key_off, dedup_key_len) = match meta_id {
            Some(id) => push_pool_str(pool, id),
            None => (0, 0),
        };
        let (model_off, model_len) = match meta_model {
            Some(m) => push_pool_str(pool, m),
            None => (0, 0),
        };
        return LineOutcome::Record(RawRecord {
            kind: RECORD_KIND_SESSION_META,
            line_start,
            line_end,
            dedup_key_off,
            dedup_key_len,
            model_off,
            model_len,
            ..RawRecord::default()
        });
    }

    if top_type.as_deref() != Some("event_msg")
        || payload_type.as_deref() != Some("token_count")
        || !info_present
        || !last_usage_present
    {
        return LineOutcome::Ignore;
    }

    let mut flags: u32 = 0;
    let mut cumulative_total = 0.0;
    if total_usage_present {
        if let Some(tot) = cumulative_total_opt {
            if tot.is_finite() {
                if tot <= *last_total_tokens {
                    return LineOutcome::Ignore;
                }
                *last_total_tokens = tot;
                flags |= FLAG_HAS_CUMULATIVE_TOTAL_TOKENS;
                cumulative_total = tot;
            }
        }
    }

    let raw_input = to_positive_int(raw_input_opt);
    let cache_read = to_positive_int(cached_input_opt);
    let cache_write = to_positive_int(cache_write_opt);
    let uncached = (raw_input - cache_read - cache_write).max(0.0);
    let total_output = to_positive_int(output_opt);
    let (thinking, visible) = match reasoning_opt {
        Some(v) if v.is_finite() && v >= 0.0 => {
            let t = (v + 0.5).floor();
            flags |= FLAG_HAS_THINKING_TOKENS | FLAG_HAS_VISIBLE_OUTPUT_TOKENS;
            (t, (total_output - t).max(0.0))
        }
        _ => (0.0, 0.0),
    };
    let total_input = uncached + cache_write + cache_read;

    if total_input <= 0.0 && total_output <= 0.0 {
        return LineOutcome::Ignore;
    }

    let step_model_owned = info_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_owned)
        .or_else(|| latest_model.clone());

    if let Some(ref m) = step_model_owned {
        *latest_model = Some(m.clone());
    }

    let (model_off, model_len) = match step_model_owned.as_deref() {
        Some(m) => push_pool_str(pool, m),
        None => (0, 0),
    };

    let (ts_flag, ts_ms, raw_ts_off, raw_ts_len) =
        encode_timestamp(&top_timestamp, pool).unwrap_or((0, 0.0, 0, 0));
    flags |= ts_flag;

    LineOutcome::Record(RawRecord {
        kind: RECORD_KIND_STEP,
        flags,
        line_start,
        line_end,
        timestamp_ms: ts_ms,
        uncached_input: uncached,
        cache_write_input: cache_write,
        cache_read_input: cache_read,
        total_output,
        thinking_tokens: thinking,
        visible_output: visible,
        total_input,
        cumulative_total,
        dedup_key_off: 0,
        dedup_key_len: 0,
        model_off,
        model_len,
        raw_ts_off,
        raw_ts_len,
    })
}

// ============================================================================
// Fast ISO-8601 UTC/Offset Timestamp Parser
// ============================================================================

fn parse_digits(b: &[u8]) -> Option<u32> {
    let mut v = 0u32;
    for &c in b {
        if !c.is_ascii_digit() {
            return None;
        }
        v = v.checked_mul(10)?.checked_add((c - b'0') as u32)?;
    }
    Some(v)
}

fn is_leap_year(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(y) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = (year as i64) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + (doe as i64) - 719468
}

pub fn parse_iso8601_utc_ms(s: &str) -> Option<f64> {
    let b = s.as_bytes();
    if b.len() < 20 {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't' && b[10] != b' ') {
        return None;
    }
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = parse_digits(&b[0..4])? as i32;
    let month = parse_digits(&b[5..7])?;
    let day = parse_digits(&b[8..10])?;
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let hour = parse_digits(&b[11..13])?;
    let minute = parse_digits(&b[14..16])?;
    let second = parse_digits(&b[17..19])?;
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }

    let mut pos = 19usize;
    let mut millis = 0i64;
    if pos < b.len() && b[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < b.len() && b[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac_len = pos - frac_start;
        if frac_len == 0 {
            return None;
        }
        let d0 = (b[frac_start] - b'0') as i64;
        let d1 = if frac_len >= 2 {
            (b[frac_start + 1] - b'0') as i64
        } else {
            0
        };
        let d2 = if frac_len >= 3 {
            (b[frac_start + 2] - b'0') as i64
        } else {
            0
        };
        millis = d0 * 100 + d1 * 10 + d2;
    }

    if pos >= b.len() {
        return None;
    }
    let offset_ms: i64 = match b[pos] {
        b'Z' | b'z' => {
            pos += 1;
            0
        }
        sign @ (b'+' | b'-') => {
            pos += 1;
            let (tz_h, tz_m) = if pos + 5 == b.len() && b[pos + 2] == b':' {
                let h = parse_digits(&b[pos..pos + 2])?;
                let m = parse_digits(&b[pos + 3..pos + 5])?;
                pos += 5;
                (h, m)
            } else if pos + 4 == b.len() {
                let h = parse_digits(&b[pos..pos + 2])?;
                let m = parse_digits(&b[pos + 2..pos + 4])?;
                pos += 4;
                (h, m)
            } else {
                return None;
            };
            if tz_h > 23 || tz_m > 59 {
                return None;
            }
            let total = ((tz_h as i64) * 60 + (tz_m as i64)) * 60_000;
            if sign == b'+' {
                total
            } else {
                -total
            }
        }
        _ => return None,
    };

    if pos != b.len() {
        return None;
    }

    let days = days_from_civil(year, month, day);
    let day_ms = ((hour as i64) * 3600 + (minute as i64) * 60 + (second as i64)) * 1000 + millis;
    Some((days * 86_400_000 + day_ms - offset_ms) as f64)
}

// ============================================================================
// Zero-Alloc Ping-Pong Escape-Aware Sensitive Text Redactor
// ============================================================================

const MASK_SLASH: u32 = 1 << 0;
const MASK_BACKSLASH: u32 = 1 << 1;
const MASK_COLON: u32 = 1 << 2;
const MASK_EQ: u32 = 1 << 3;
const MASK_AT: u32 = 1 << 4;
const MASK_QUOTE: u32 = 1 << 5;
const MASK_DASH: u32 = 1 << 6;
const MASK_SPACE: u32 = 1 << 7;

#[inline]
fn char_feature_bit(b: u8) -> u32 {
    match b {
        b'/' => MASK_SLASH,
        b'\\' => MASK_BACKSLASH,
        b':' => MASK_COLON,
        b'=' => MASK_EQ,
        b'@' => MASK_AT,
        b'"' => MASK_QUOTE,
        b'-' => MASK_DASH,
        b' ' => MASK_SPACE,
        _ => 0,
    }
}

#[inline]
fn is_js_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_js_word_boundary(bytes: &[u8], pos: usize) -> bool {
    let left = pos > 0 && is_js_word_byte(bytes[pos - 1]);
    let right = pos < bytes.len() && is_js_word_byte(bytes[pos]);
    left != right
}

#[inline]
fn is_home_boundary_char(c: u8) -> bool {
    matches!(
        c,
        b'\\' | b'/' | b' ' | b'"' | b'\'' | b';' | b',' | b')' | b'}' | b']'
    )
}

/// Scans an escape-aware quoted value starting at `start`:
/// - Direct `"..."` or `'...'`: skips `\\.` escape pairs (`\"`, `\'`, `\\`, etc.) up to unescaped closing quote (or `ib.len()` if unclosed).
/// - JSON-escaped `\"...\"` or `\'...\'` (e.g. inside `{"cmd": "cli --password \"secret\\\"tail\" --ok"}`):
///   handles JSON-escaped inner quotes (`\\\"`, `bs_count % 4 == 3`) vs closing escaped quote (`\"` or `\\\\\"`, `bs_count % 4 == 1`).
#[inline]
fn scan_quoted_secret_end(ib: &[u8], start: usize) -> Option<usize> {
    if start >= ib.len() {
        return None;
    }
    let first = ib[start];
    if first == b'"' || first == b'\'' {
        let mut p = start + 1;
        while p < ib.len() {
            let c = ib[p];
            if c == b'\\' {
                p = (p + 2).min(ib.len());
            } else if c == first {
                return Some(p + 1);
            } else {
                p += 1;
            }
        }
        return Some(ib.len());
    }

    if first == b'\\' && start + 1 < ib.len() && (ib[start + 1] == b'"' || ib[start + 1] == b'\'')
    {
        let q = ib[start + 1];
        let mut p = start + 2;
        while p < ib.len() {
            if ib[p] == b'\\' {
                let mut bs = 0usize;
                while p + bs < ib.len() && ib[p + bs] == b'\\' {
                    bs += 1;
                }
                if p + bs < ib.len() && ib[p + bs] == q {
                    if bs % 4 == 1 {
                        // Closing JSON-escaped quote `\"` (after `bs - 1` escaped backslashes)
                        return Some(p + bs + 1);
                    }
                    // Inner JSON-escaped quote `\\\"` -> keep scanning
                    p += bs + 1;
                    continue;
                }
                p += bs;
                continue;
            }
            if ib[p] == q {
                // Outer JSON string closed before inner escaped quote
                return Some(p);
            }
            p += 1;
        }
        return Some(ib.len());
    }

    None
}

/// Scans a balanced JSON `{...}` or `[...]` value starting at `start` (respecting escaped quotes inside strings).
fn scan_balanced_json_container_end(ib: &[u8], start: usize) -> Option<usize> {
    if start >= ib.len() || !matches!(ib[start], b'{' | b'[') {
        return None;
    }
    let mut depth = 0usize;
    let mut p = start;
    while p < ib.len() {
        let c = ib[p];
        if c == b'"' || c == b'\'' {
            p = scan_quoted_secret_end(ib, p).unwrap_or(ib.len());
            continue;
        }
        match c {
            b'{' | b'[' => depth += 1,
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(p + 1);
                }
            }
            _ => {}
        }
        p += 1;
    }
    Some(ib.len())
}

#[inline]
fn is_unquoted_secret_delim(b: u8, stop_on_paren: bool, stop_on_brace: bool) -> bool {
    matches!(b, b' ' | b'"' | b'\'' | b';' | b',' | b'&')
        || (stop_on_paren && b == b')')
        || (stop_on_brace && b == b'}')
}

/// Returns `true` if byte position `pos` lies inside an open double-quoted (`"..."`) literal.
#[inline]
fn is_inside_double_quoted_literal(ib: &[u8], pos: usize) -> bool {
    let prefix = &ib[..pos.min(ib.len())];
    if find_byte_fast(prefix, b'"').is_none() {
        return false;
    }
    let mut in_quotes = false;
    let mut i = 0usize;
    while i < prefix.len() {
        let c = prefix[i];
        if c == b'\\' && in_quotes {
            i = (i + 2).min(prefix.len());
            continue;
        }
        if c == b'"' {
            in_quotes = !in_quotes;
        }
        i += 1;
    }
    in_quotes
}

/// Scans an unquoted secret value starting at `start`, treating both POSIX single-backslash escapes
/// (`\ `, `\;`, `\,`, `\&`, etc.) and JSON-double-escaped sequences inside `"..."` JSON string literals
/// (`\\ `, `\\;`, `\\,`, etc. produced by `JSON.stringify`) as part of the secret token.
#[inline]
fn scan_unquoted_secret_end(
    ib: &[u8],
    start: usize,
    stop_on_paren: bool,
    stop_on_brace: bool,
    in_json_str: bool,
) -> usize {
    let mut e = start;
    while e < ib.len() {
        let c = ib[e];
        if c == b'\\' {
            let mut bs = 0usize;
            while e + bs < ib.len() && ib[e + bs] == b'\\' {
                bs += 1;
            }
            if e + bs >= ib.len() {
                e += bs;
                break;
            }
            let after = ib[e + bs];
            if after == b'"' || after == b'\'' {
                if in_json_str && after == b'"' {
                    if bs % 2 == 0 {
                        // Even backslashes in JSON (`\\"`): literal backslash(es) right before closing outer `"`
                        e += bs;
                        break;
                    }
                    if bs % 4 == 3 {
                        // `\\\"` doubly-escaped inner quote inside JSON string
                        e += bs + 1;
                        continue;
                    }
                    // `bs % 4 == 1` (`\"`): escaped quote inside JSON string
                    if e + bs + 1 < ib.len()
                        && !is_unquoted_secret_delim(ib[e + bs + 1], stop_on_paren, stop_on_brace)
                    {
                        e += bs + 1;
                        continue;
                    }
                    e += bs - 1;
                    break;
                }
                if bs % 2 == 1 {
                    if e + bs + 1 < ib.len()
                        && !is_unquoted_secret_delim(ib[e + bs + 1], stop_on_paren, stop_on_brace)
                    {
                        e += bs + 1;
                        continue;
                    }
                    e += bs - 1;
                    break;
                }
                e += bs;
                continue;
            }

            let escapes_next = if in_json_str {
                bs == 1 || (bs % 4) == 2
            } else {
                (bs % 2) == 1
            };

            if escapes_next {
                if after == b' ' {
                    let starts_long_flag = e + bs + 2 < ib.len()
                        && ib[e + bs + 1] == b'-'
                        && ib[e + bs + 2] == b'-';
                    if e + bs + 1 < ib.len() && ib[e + bs + 1] != b' ' && !starts_long_flag {
                        e += bs + 1;
                        continue;
                    }
                    e += bs;
                    break;
                }
                e += bs + 1;
                continue;
            }

            // Even literal backslashes (`\\` in raw or `\\\\` in JSON): consume backslashes and let loop inspect `after`
            e += bs;
            continue;
        }
        if is_unquoted_secret_delim(c, stop_on_paren, stop_on_brace) {
            break;
        }
        e += 1;
    }
    e
}

fn normalize_ws_and_scan_features(raw: &str, dst: &mut String) -> u32 {
    dst.clear();
    let rb = raw.as_bytes();
    let mut mask = 0u32;
    let mut pending_space = false;

    if rb.iter().all(|&b| b < 0x80) {
        for &b in rb {
            if b <= 0x20 || b == 0x7f {
                if !dst.is_empty() {
                    pending_space = true;
                }
            } else {
                if pending_space {
                    dst.push(' ');
                    mask |= MASK_SPACE;
                    pending_space = false;
                }
                mask |= char_feature_bit(b);
                dst.push(b as char);
            }
        }
        return mask;
    }

    for ch in raw.chars() {
        let is_ws_or_ctrl =
            (ch as u32) <= 0x20 || ch == '\x7f' || ch.is_whitespace() || ch == '\u{feff}';
        if is_ws_or_ctrl {
            if !dst.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                dst.push(' ');
                mask |= MASK_SPACE;
                pending_space = false;
            }
            if ch.is_ascii() {
                mask |= char_feature_bit(ch as u8);
            }
            dst.push(ch);
        }
    }
    mask
}

fn pass_home_with_boundary(src: &str, prefix: &str, dst: &mut String) -> bool {
    if prefix.is_empty() || src.len() < prefix.len() {
        return false;
    }
    let ib = src.as_bytes();
    let pb = prefix.as_bytes();
    let mut last_emit = 0usize;
    let mut i = 0usize;
    let max = ib.len() - pb.len();

    while i <= max {
        if let Some(rel) = find_byte_fast(&ib[i..=max], pb[0]) {
            i += rel;
            if &ib[i..i + pb.len()] == pb {
                let after = i + pb.len();
                if after == ib.len() || is_home_boundary_char(ib[after]) {
                    if last_emit == 0 {
                        dst.clear();
                    }
                    dst.push_str(&src[last_emit..i]);
                    dst.push('~');
                    i = after;
                    last_emit = i;
                    continue;
                }
            }
            i += 1;
        } else {
            break;
        }
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn pass_posix_user_dirs(src: &str, root: &[u8], dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() <= root.len() {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;
    let max = ib.len() - root.len() - 1;

    while i <= max {
        if let Some(rel) = find_byte_fast(&ib[i..=max], b'/') {
            i += rel;
            if &ib[i..i + root.len()] == root {
                let user_start = i + root.len();
                let mut end = user_start;
                while end < ib.len()
                    && !matches!(
                        ib[end],
                        b'/' | b' ' | b'"' | b'\'' | b';' | b',' | b')' | b'}'
                    )
                {
                    end += 1;
                }
                if end > user_start {
                    if last_emit == 0 {
                        dst.clear();
                    }
                    dst.push_str(&src[last_emit..i]);
                    dst.push('~');
                    i = end;
                    last_emit = i;
                    continue;
                }
            }
            i += 1;
        } else {
            break;
        }
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn pass_windows_user_dirs(src: &str, double_slash: bool, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    let mid: &[u8] = if double_slash {
        b":\\\\Users\\\\"
    } else {
        b":\\Users\\"
    };
    let pat_len = 1 + mid.len();
    if ib.len() <= pat_len {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;
    let max = ib.len() - pat_len - 1;

    while i <= max {
        if let Some(rel) = find_byte_fast(&ib[i + 1..=max + 1], b':') {
            let drive_idx = i + rel;
            if ib[drive_idx].is_ascii_alphabetic()
                && drive_idx + pat_len < ib.len()
                && &ib[drive_idx + 1..drive_idx + pat_len] == mid
            {
                let user_start = drive_idx + pat_len;
                let mut end = user_start;
                while end < ib.len()
                    && !matches!(
                        ib[end],
                        b'\\' | b' ' | b'"' | b'\'' | b';' | b',' | b')' | b'}'
                    )
                {
                    end += 1;
                }
                if end > user_start {
                    if last_emit == 0 {
                        dst.clear();
                    }
                    dst.push_str(&src[last_emit..drive_idx]);
                    dst.push('~');
                    i = end;
                    last_emit = i;
                    continue;
                }
            }
            i = drive_idx + 1;
        } else {
            break;
        }
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn pass_url_credentials(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() < 10 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i + 8 < ib.len() {
        if (ib[i] == b'h' || ib[i] == b'H') && is_js_word_boundary(ib, i) {
            let proto_len = if ib[i..].len() >= 8 && ib[i..i + 8].eq_ignore_ascii_case(b"https://")
            {
                8
            } else if ib[i..].len() >= 7 && ib[i..i + 7].eq_ignore_ascii_case(b"http://") {
                7
            } else {
                0
            };
            if proto_len > 0 {
                let user_start = i + proto_len;
                let mut u = user_start;
                while u < ib.len() && !matches!(ib[u], b'/' | b' ' | b':' | b'@') {
                    u += 1;
                }
                if u > user_start && u < ib.len() && ib[u] == b':' {
                    let pass_start = u + 1;
                    let mut p = pass_start;
                    while p < ib.len() && !matches!(ib[p], b'/' | b' ' | b'@') {
                        p += 1;
                    }
                    if p > pass_start && p < ib.len() && ib[p] == b'@' {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..user_start]);
                        dst.push_str("[REDACTED]@");
                        i = p + 1;
                        last_emit = i;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn match_auth_scheme_prefix(b: &[u8]) -> usize {
    for kw in [
        &b"bearer"[..],
        &b"basic"[..],
        &b"digest"[..],
        &b"token"[..],
    ] {
        if b.len() > kw.len() && b[..kw.len()].eq_ignore_ascii_case(kw) && b[kw.len()] == b' ' {
            let mut p = kw.len();
            while p < b.len() && b[p] == b' ' {
                p += 1;
            }
            return p;
        }
    }
    0
}

fn pass_authorization_header(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    let kw = b"authorization";
    if ib.len() <= kw.len() {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i + kw.len() < ib.len() {
        if (ib[i] == b'a' || ib[i] == b'A')
            && is_js_word_boundary(ib, i)
            && ib[i..i + kw.len()].eq_ignore_ascii_case(kw)
        {
            let mut p = i + kw.len();
            while p < ib.len() && ib[p] == b' ' {
                p += 1;
            }
            if p < ib.len() && (ib[p] == b':' || ib[p] == b'=') {
                p += 1;
                while p < ib.len() && ib[p] == b' ' {
                    p += 1;
                }
                let val_start = p;
                if val_start < ib.len() {
                    let val_end = if let Some(q_end) = scan_quoted_secret_end(ib, val_start) {
                        Some(q_end)
                    } else {
                        let in_json_str = is_inside_double_quoted_literal(ib, val_start);
                        let scheme_off = match_auth_scheme_prefix(&ib[val_start..]);
                        let after_scheme = val_start + scheme_off;
                        let e =
                            scan_unquoted_secret_end(ib, after_scheme, false, true, in_json_str);
                        if e > after_scheme {
                            Some(e)
                        } else {
                            let e2 =
                                scan_unquoted_secret_end(ib, val_start, false, true, in_json_str);
                            if e2 > val_start {
                                Some(e2)
                            } else {
                                None
                            }
                        }
                    };

                    if let Some(end_idx) = val_end {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..val_start]);
                        dst.push_str("[REDACTED]");
                        i = end_idx;
                        last_emit = i;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn pass_bearer_tokens(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    let kw = b"bearer";
    if ib.len() <= kw.len() + 1 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i + kw.len() + 1 < ib.len() {
        if (ib[i] == b'b' || ib[i] == b'B')
            && is_js_word_boundary(ib, i)
            && ib[i..i + kw.len()].eq_ignore_ascii_case(kw)
            && ib[i + kw.len()] == b' '
        {
            let mut p = i + kw.len();
            while p < ib.len() && ib[p] == b' ' {
                p += 1;
            }
            let tok_start = p;
            while p < ib.len()
                && (ib[p].is_ascii_alphanumeric()
                    || matches!(ib[p], b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-'))
            {
                p += 1;
            }
            if p > tok_start {
                if last_emit == 0 {
                    dst.clear();
                }
                dst.push_str(&src[last_emit..i]);
                dst.push_str("Bearer [REDACTED]");
                i = p;
                last_emit = i;
                continue;
            }
        }
        i += 1;
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

#[inline]
fn ends_with_secret_keyword(key_bytes: &[u8], include_auth: bool) -> bool {
    if key_bytes.len() < 3 {
        return false;
    }
    match key_bytes[key_bytes.len() - 1].to_ascii_lowercase() {
        b'd' => {
            (key_bytes.len() >= 8
                && key_bytes[key_bytes.len() - 8..].eq_ignore_ascii_case(b"password"))
                || (key_bytes.len() >= 6
                    && key_bytes[key_bytes.len() - 6..].eq_ignore_ascii_case(b"passwd"))
                || key_bytes[key_bytes.len() - 3..].eq_ignore_ascii_case(b"pwd")
        }
        b'n' => {
            (key_bytes.len() >= 5
                && key_bytes[key_bytes.len() - 5..].eq_ignore_ascii_case(b"token"))
                || (include_auth
                    && key_bytes.len() >= 13
                    && key_bytes[key_bytes.len() - 13..].eq_ignore_ascii_case(b"authorization"))
        }
        b'y' => {
            (key_bytes.len() >= 6
                && key_bytes[key_bytes.len() - 6..].eq_ignore_ascii_case(b"apikey"))
                || (key_bytes.len() >= 7
                    && (key_bytes[key_bytes.len() - 7..].eq_ignore_ascii_case(b"api-key")
                        || key_bytes[key_bytes.len() - 7..].eq_ignore_ascii_case(b"api_key")))
                || (key_bytes.len() >= 9
                    && key_bytes[key_bytes.len() - 9..].eq_ignore_ascii_case(b"accesskey"))
                || (key_bytes.len() >= 10
                    && (key_bytes[key_bytes.len() - 10..].eq_ignore_ascii_case(b"access-key")
                        || key_bytes[key_bytes.len() - 10..].eq_ignore_ascii_case(b"access_key")))
        }
        b't' => {
            key_bytes.len() >= 6
                && key_bytes[key_bytes.len() - 6..].eq_ignore_ascii_case(b"secret")
        }
        b'h' => {
            include_auth
                && key_bytes.len() >= 4
                && key_bytes[key_bytes.len() - 4..].eq_ignore_ascii_case(b"auth")
        }
        _ => false,
    }
}

#[inline]
fn is_ident_key_byte(b: u8, allow_dot: bool) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || (allow_dot && b == b'.')
}

fn pass_json_secret_keys(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() < 6 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i < ib.len() {
        let Some(rel_q) = find_byte_fast(&ib[i..], b'"') else {
            break;
        };
        i += rel_q;
        let key_start = i + 1;
        let mut k = key_start;
        while k < ib.len() && is_ident_key_byte(ib[k], true) {
            k += 1;
        }
        if k > key_start
            && k < ib.len()
            && ib[k] == b'"'
            && ends_with_secret_keyword(&ib[key_start..k], true)
        {
            let mut p = k + 1;
            while p < ib.len() && ib[p] == b' ' {
                p += 1;
            }
            if p < ib.len() && ib[p] == b':' {
                p += 1;
                while p < ib.len() && ib[p] == b' ' {
                    p += 1;
                }
                let val_start = p;
                if val_start < ib.len() {
                    let val_end = if let Some(q_end) = scan_quoted_secret_end(ib, val_start) {
                        Some(q_end)
                    } else if let Some(c_end) = scan_balanced_json_container_end(ib, val_start) {
                        Some(c_end)
                    } else {
                        let mut e = val_start;
                        while e < ib.len() && !matches!(ib[e], b' ' | b',' | b'}' | b']') {
                            e += 1;
                        }
                        if e > val_start {
                            Some(e)
                        } else {
                            None
                        }
                    };

                    if let Some(end_idx) = val_end {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..val_start]);
                        dst.push_str("\"[REDACTED]\"");
                        i = end_idx;
                        last_emit = i;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn match_cli_flag_value(ib: &[u8], val_start: usize, allow_double_dash: bool) -> Option<usize> {
    if val_start >= ib.len() {
        return None;
    }
    if let Some(q_end) = scan_quoted_secret_end(ib, val_start) {
        return Some(q_end);
    }
    if !allow_double_dash && val_start + 2 <= ib.len() && &ib[val_start..val_start + 2] == b"--" {
        return None;
    }
    let in_json_str = is_inside_double_quoted_literal(ib, val_start);
    let e = scan_unquoted_secret_end(ib, val_start, true, false, in_json_str);
    if e > val_start {
        Some(e)
    } else {
        None
    }
}

fn pass_cli_secret_flags(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() < 5 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i < ib.len() {
        let Some(rel_dash) = find_byte_fast(&ib[i..], b'-') else {
            break;
        };
        let flag_start = i + rel_dash;
        let valid_pre =
            flag_start == 0 || matches!(ib[flag_start - 1], b' ' | b'(' | b';' | b'"' | b'\'');

        if valid_pre {
            let dashes = if flag_start + 1 < ib.len() && ib[flag_start + 1] == b'-' {
                2usize
            } else {
                1usize
            };
            let name_start = flag_start + dashes;
            let mut k = name_start;
            while k < ib.len() && is_ident_key_byte(ib[k], false) {
                k += 1;
            }
            if k > name_start && ends_with_secret_keyword(&ib[name_start..k], false) {
                let mut p = k;
                while p < ib.len() && ib[p] == b' ' {
                    p += 1;
                }
                if p < ib.len() && ib[p] == b'=' {
                    p += 1;
                    while p < ib.len() && ib[p] == b' ' {
                        p += 1;
                    }
                    let sep_end = p;
                    if let Some(val_end) = match_cli_flag_value(ib, sep_end, true) {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..sep_end]);
                        dst.push_str("[REDACTED]");
                        i = val_end;
                        last_emit = i;
                        continue;
                    }
                } else if p > k && p < ib.len() {
                    let sep_end = p;
                    if let Some(val_end) = match_cli_flag_value(ib, sep_end, false) {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..sep_end]);
                        dst.push_str("[REDACTED]");
                        i = val_end;
                        last_emit = i;
                        continue;
                    }
                }
            }
            i = k.max(flag_start + 1);
        } else {
            i = flag_start + 1;
        }
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn pass_unquoted_secret_assignments(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() < 5 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i < ib.len() {
        if is_ident_key_byte(ib[i], true) && is_js_word_boundary(ib, i) {
            let mut k = i;
            while k < ib.len() && is_ident_key_byte(ib[k], true) {
                k += 1;
            }
            if ends_with_secret_keyword(&ib[i..k], true) {
                let mut p = k;
                while p < ib.len() && ib[p] == b' ' {
                    p += 1;
                }
                if p < ib.len() && (ib[p] == b':' || ib[p] == b'=') {
                    p += 1;
                    while p < ib.len() && ib[p] == b' ' {
                        p += 1;
                    }
                    let sep_end = p;
                    if sep_end < ib.len() {
                        let val_end = if let Some(q_end) = scan_quoted_secret_end(ib, sep_end) {
                            Some(q_end)
                        } else {
                            let in_json_str = is_inside_double_quoted_literal(ib, sep_end);
                            let e = scan_unquoted_secret_end(ib, sep_end, false, true, in_json_str);
                            if e > sep_end {
                                Some(e)
                            } else {
                                None
                            }
                        };

                        if let Some(end_idx) = val_end {
                            if last_emit == 0 {
                                dst.clear();
                            }
                            dst.push_str(&src[last_emit..sep_end]);
                            dst.push_str("[REDACTED]");
                            i = end_idx;
                            last_emit = i;
                            continue;
                        }
                    }
                }
            }
            i = k;
        } else {
            i += 1;
        }
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn backtrack_to_word_boundary(ib: &[u8], min_end: usize, mut end: usize) -> Option<usize> {
    while end >= min_end {
        if is_js_word_boundary(ib, end) {
            return Some(end);
        }
        end -= 1;
    }
    None
}

fn pass_known_secret_tokens(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() < 12 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i < ib.len() {
        let c = ib[i];
        if matches!(c, b'g' | b's' | b'A' | b'x' | b'e') && is_js_word_boundary(ib, i) {
            if c == b'g'
                && i + 20 <= ib.len()
                && ib[i + 1] == b'h'
                && matches!(ib[i + 2], b'p' | b'o' | b'u' | b's' | b'r')
                && ib[i + 3] == b'_'
            {
                let mut e = i + 4;
                while e < ib.len() && is_js_word_byte(ib[e]) {
                    e += 1;
                }
                if e - (i + 4) >= 16 {
                    if last_emit == 0 {
                        dst.clear();
                    }
                    dst.push_str(&src[last_emit..i]);
                    dst.push_str("[REDACTED]");
                    i = e;
                    last_emit = i;
                    continue;
                }
            }

            if c == b'g' && i + 31 <= ib.len() && ib[i..].starts_with(b"github_pat_") {
                let mut e = i + 11;
                while e < ib.len() && is_js_word_byte(ib[e]) {
                    e += 1;
                }
                if e - (i + 11) >= 20 {
                    if last_emit == 0 {
                        dst.clear();
                    }
                    dst.push_str(&src[last_emit..i]);
                    dst.push_str("[REDACTED]");
                    i = e;
                    last_emit = i;
                    continue;
                }
            }

            if c == b's' && i + 13 <= ib.len() && ib[i..].starts_with(b"sk-") {
                let mut e = i + 3;
                while e < ib.len() && (is_js_word_byte(ib[e]) || ib[e] == b'-') {
                    e += 1;
                }
                if e - (i + 3) >= 10 {
                    if let Some(valid_end) = backtrack_to_word_boundary(ib, i + 13, e) {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..i]);
                        dst.push_str("[REDACTED]");
                        i = valid_end;
                        last_emit = i;
                        continue;
                    }
                }
            }

            if c == b'A'
                && i + 20 <= ib.len()
                && (ib[i..].starts_with(b"AKIA") || ib[i..].starts_with(b"ASIA"))
                && ib[i + 4..i + 20]
                    .iter()
                    .all(|&ch| ch.is_ascii_uppercase() || ch.is_ascii_digit())
                && is_js_word_boundary(ib, i + 20)
            {
                if last_emit == 0 {
                    dst.clear();
                }
                dst.push_str(&src[last_emit..i]);
                dst.push_str("[REDACTED]");
                i += 20;
                last_emit = i;
                continue;
            }

            if c == b'x'
                && i + 15 <= ib.len()
                && ib[i..].starts_with(b"xox")
                && matches!(ib[i + 3], b'b' | b'a' | b'p' | b'r' | b's')
                && ib[i + 4] == b'-'
            {
                let mut e = i + 5;
                while e < ib.len() && (ib[e].is_ascii_alphanumeric() || ib[e] == b'-') {
                    e += 1;
                }
                if e - (i + 5) >= 10 {
                    if let Some(valid_end) = backtrack_to_word_boundary(ib, i + 15, e) {
                        if last_emit == 0 {
                            dst.clear();
                        }
                        dst.push_str(&src[last_emit..i]);
                        dst.push_str("[REDACTED]");
                        i = valid_end;
                        last_emit = i;
                        continue;
                    }
                }
            }

            if c == b'e' && i + 26 <= ib.len() && ib[i..].starts_with(b"eyJ") {
                let mut p1 = i + 3;
                while p1 < ib.len() && (is_js_word_byte(ib[p1]) || ib[p1] == b'-') {
                    p1 += 1;
                }
                if p1 - (i + 3) >= 8
                    && p1 + 12 < ib.len()
                    && ib[p1] == b'.'
                    && ib[p1 + 1..].starts_with(b"eyJ")
                {
                    let seg2_start = p1 + 4;
                    let mut p2 = seg2_start;
                    while p2 < ib.len() && (is_js_word_byte(ib[p2]) || ib[p2] == b'-') {
                        p2 += 1;
                    }
                    if p2 - seg2_start >= 8 && p2 + 3 <= ib.len() && ib[p2] == b'.' {
                        let seg3_start = p2 + 1;
                        let mut p3 = seg3_start;
                        while p3 < ib.len() && (is_js_word_byte(ib[p3]) || ib[p3] == b'-') {
                            p3 += 1;
                        }
                        if p3 - seg3_start >= 2 {
                            if let Some(valid_end) =
                                backtrack_to_word_boundary(ib, seg3_start + 2, p3)
                            {
                                if last_emit == 0 {
                                    dst.clear();
                                }
                                dst.push_str(&src[last_emit..i]);
                                dst.push_str("[REDACTED]");
                                i = valid_end;
                                last_emit = i;
                                continue;
                            }
                        }
                    }
                }
            }
        }
        if is_js_word_byte(c) {
            i += 1;
            while i < ib.len() && is_js_word_byte(ib[i]) {
                i += 1;
            }
        } else {
            i += 1;
        }
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

#[inline]
fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

#[inline]
fn is_email_domain_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'.' || b == b'-'
}

fn pass_emails(src: &str, dst: &mut String) -> bool {
    let ib = src.as_bytes();
    if ib.len() < 6 {
        return false;
    }
    let mut last_emit = 0usize;
    let mut search_from = 0usize;

    while search_from < ib.len() {
        let Some(rel_at) = find_byte_fast(&ib[search_from..], b'@') else {
            break;
        };
        let at_pos = search_from + rel_at;
        if at_pos == last_emit || at_pos + 4 > ib.len() {
            search_from = at_pos + 1;
            continue;
        }
        let mut min_local = at_pos;
        while min_local > last_emit && is_email_local_byte(ib[min_local - 1]) {
            min_local -= 1;
        }
        let mut local_start = min_local;
        while local_start < at_pos && !is_js_word_boundary(ib, local_start) {
            local_start += 1;
        }
        if local_start < at_pos {
            let dom_start = at_pos + 1;
            let mut dom_max = dom_start;
            while dom_max < ib.len() && is_email_domain_byte(ib[dom_max]) {
                dom_max += 1;
            }
            let mut matched_end: Option<usize> = None;
            if dom_max > dom_start + 3 {
                let mut dot = dom_max - 2;
                while dot > dom_start {
                    if ib[dot] == b'.' {
                        let tld_start = dot + 1;
                        let mut tld_end = tld_start;
                        while tld_end < ib.len() && ib[tld_end].is_ascii_alphabetic() {
                            tld_end += 1;
                        }
                        if tld_end - tld_start >= 2 {
                            if let Some(valid_end) =
                                backtrack_to_word_boundary(ib, tld_start + 2, tld_end)
                            {
                                matched_end = Some(valid_end);
                                break;
                            }
                        }
                    }
                    dot -= 1;
                }
            }
            if let Some(end_idx) = matched_end {
                if last_emit == 0 {
                    dst.clear();
                }
                dst.push_str(&src[last_emit..local_start]);
                dst.push_str("[REDACTED]");
                last_emit = end_idx;
                search_from = end_idx;
                continue;
            }
        }
        search_from = at_pos + 1;
    }
    if last_emit == 0 {
        return false;
    }
    dst.push_str(&src[last_emit..]);
    true
}

fn write_truncated_utf16(s: &str, max_chars: usize, out: &mut Vec<u8>) {
    let sb = s.as_bytes();
    if max_chars == 0 {
        out.extend_from_slice(sb);
        return;
    }
    if sb.iter().all(|&b| b < 0x80) {
        if sb.len() <= max_chars {
            out.extend_from_slice(sb);
        } else if max_chars <= 3 {
            for _ in 0..max_chars {
                out.push(b'.');
            }
        } else {
            out.extend_from_slice(&sb[..max_chars - 3]);
            out.extend_from_slice(b"...");
        }
        return;
    }

    let total_utf16: usize = s.chars().map(char::len_utf16).sum();
    if total_utf16 <= max_chars {
        out.extend_from_slice(sb);
        return;
    }
    if max_chars <= 3 {
        for _ in 0..max_chars {
            out.push(b'.');
        }
        return;
    }
    let keep = max_chars - 3;
    let mut used = 0usize;
    let mut byte_end = 0usize;
    for (idx, ch) in s.char_indices() {
        let w = ch.len_utf16();
        if used + w > keep {
            break;
        }
        used += w;
        byte_end = idx + ch.len_utf8();
    }
    out.extend_from_slice(&sb[..byte_end]);
    out.extend_from_slice(b"...");
}

fn redact_with_scratch(
    raw: &str,
    raw_home: &str,
    max_chars: usize,
    scratch: &mut RedactScratch,
    out: &mut Vec<u8>,
) {
    if raw.is_empty() {
        return;
    }
    scratch.update_home(raw_home);

    let mask = normalize_ws_and_scan_features(raw, &mut scratch.buf_a);
    if scratch.buf_a.is_empty() {
        return;
    }

    let RedactScratch {
        ref mut buf_a,
        ref mut buf_b,
        ref cached_trimmed_home,
        ref cached_escaped_home,
        cached_home_valid,
        ..
    } = *scratch;

    let mut in_a = true;

    macro_rules! run_pass {
        ($cond:expr, $call:expr) => {
            if $cond {
                let changed = if in_a {
                    $call(buf_a.as_str(), buf_b)
                } else {
                    $call(buf_b.as_str(), buf_a)
                };
                if changed {
                    in_a = !in_a;
                }
            }
        };
    }

    if cached_home_valid {
        if !cached_escaped_home.is_empty() {
            run_pass!(
                (mask & MASK_BACKSLASH) != 0,
                |s, d| pass_home_with_boundary(s, cached_escaped_home.as_str(), d)
            );
        }
        run_pass!(true, |s, d| pass_home_with_boundary(
            s,
            cached_trimmed_home.as_str(),
            d
        ));
    }

    run_pass!((mask & MASK_SLASH) != 0, |s, d| pass_posix_user_dirs(
        s,
        b"/Users/",
        d
    ));
    run_pass!((mask & MASK_SLASH) != 0, |s, d| pass_posix_user_dirs(
        s,
        b"/home/",
        d
    ));
    run_pass!((mask & MASK_BACKSLASH) != 0, |s, d| pass_windows_user_dirs(
        s, true, d
    ));
    run_pass!((mask & MASK_BACKSLASH) != 0, |s, d| pass_windows_user_dirs(
        s, false, d
    ));
    run_pass!(
        (mask & (MASK_SLASH | MASK_COLON | MASK_AT)) == (MASK_SLASH | MASK_COLON | MASK_AT),
        pass_url_credentials
    );
    run_pass!(
        (mask & (MASK_COLON | MASK_EQ)) != 0,
        pass_authorization_header
    );
    run_pass!((mask & MASK_SPACE) != 0, pass_bearer_tokens);
    run_pass!(
        (mask & (MASK_QUOTE | MASK_COLON)) == (MASK_QUOTE | MASK_COLON),
        pass_json_secret_keys
    );
    run_pass!(
        (mask & MASK_DASH) != 0 && (mask & (MASK_EQ | MASK_SPACE)) != 0,
        pass_cli_secret_flags
    );
    run_pass!(
        (mask & (MASK_COLON | MASK_EQ)) != 0,
        pass_unquoted_secret_assignments
    );
    run_pass!(true, pass_known_secret_tokens);
    run_pass!((mask & MASK_AT) != 0, pass_emails);

    let final_str = if in_a { buf_a.as_str() } else { buf_b.as_str() };
    write_truncated_utf16(final_str, max_chars, out);
}

pub fn redact_sensitive_str(raw: &str, raw_home: &str, max_chars: usize) -> String {
    let mut scratch = RedactScratch::new();
    let mut out = Vec::new();
    redact_with_scratch(raw, raw_home, max_chars, &mut scratch, &mut out);
    String::from_utf8(out).unwrap_or_default()
}
