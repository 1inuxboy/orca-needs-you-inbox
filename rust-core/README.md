# `needs_you_core` (Rust -> WebAssembly Core Engine)

Zero-dependency Rust (`wasm32-unknown-unknown`) acceleration module for the **Needs You Inbox** Orca plugin, bridged synchronously via `src/rust-wasm-bridge.ts` using built-in Node/V8 `WebAssembly.Module` + `WebAssembly.Instance`.

## Responsibilities

1. **`scan_jsonl_chunk`**:
   - Scans appended UTF-8 JSONL byte slices (`[parsedByteOffset..newSize)`) directly in WASM linear memory without converting multi-megabyte transcripts to UTF-16 JS strings or running `JSON.parse` on large tool-output lines.
   - Safely splits complete lines up to the final `\n` (`consumed_bytes`) and reports `trailing_partial_bytes` so split lines and multi-byte UTF-8 boundaries at EOF are deferred until the next incremental read.
   - Extracts token step metrics, deduplication keys, timestamps, and model metadata for **Antigravity** (`transcript.jsonl`), **Claude Code**, and **Codex** session logs into a compact 8-byte-aligned binary record buffer.

2. **`redact_sensitive_text`**:
   - Normalizes control characters/whitespace, replaces user home directories (including Windows JSON-escaped backslashes and cross-platform `/Users/*`, `/home/*`, `C:\Users\*` boundaries), redacts URL credentials, `Authorization` headers, `Bearer` tokens, JSON secret keys, CLI password/token flags, `key=value` assignments, known secret prefixes (`gh[pousr]_`, `github_pat_`, `sk-`, `AKIA`/`ASIA`, `xox[baprs]-`, JWT `eyJ...`), and email addresses, then truncates to `<= 120` UTF-16 code units.

3. **`hash_snapshot_fnv1a64`**:
   - Computes a fast deterministic 64-bit FNV-1a digest over UTF-8 snapshot payloads for poll short-circuiting.

## Building

Requires Rust stable with the `wasm32-unknown-unknown` target:

```powershell
rustup target add wasm32-unknown-unknown
Set-Location rust-core
$env:RUSTFLAGS = "-C target-feature=+simd128"
cargo build --target wasm32-unknown-unknown --release
Copy-Item -Force target/wasm32-unknown-unknown/release/needs_you_core.wasm ../src/needs_you_core.wasm
```

`rust-core/target/` is gitignored; only source files and the compiled `src/needs_you_core.wasm` (~134 KB) are tracked.
