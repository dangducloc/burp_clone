# ADR-2: Hand-written lenient HTTP parser on raw sockets

- Status: Accepted — recorded at M1+M2 completion
- Date: 2026-10-21

## Context

A pentest tool must forward requests byte-for-byte as the user writes them, including malformed ones (duplicate `Content-Length`, odd line endings, extra header whitespace, broken chunked encoding). Node's `http` module (llhttp) and `undici` are strict: they normalize or reject such requests and cannot round-trip them. Using them would silently alter what reaches the target — unacceptable for testing server behavior.

## Decision

Write a lenient HTTP/1.x parser and byte-exact serializer over raw `net.Socket` and `Buffer`. Preserve header order, casing, and duplicates; handle bodies per `Content-Length`, chunked, or read-until-close. Every line carries its own raw bytes and EOL so `serialize(parse(buf))` is byte-exact even for mixed line endings. Raw bytes are stored before parsing (raw bytes are the source of truth). Correctness is enforced by fast-check property tests on a malformed corpus, plus jazzer.js coverage-guided fuzzing in CI (`pnpm fuzz`).

## Evidence at M1/M2 completion

- 10-fixture malformed corpus + 80 tests green; property tests assert `serialize(parse(buf)) == buf.subarray(0, parsed.end)` for arbitrary inputs (500 × 2 runs per suite).
- Fuzzing (jazzer.js, ~200k–300k runs per session) caught a real round-trip bug the property generator could not reach: inputs without a head terminator dropped every byte after the start line (`missing-head-terminator`). Fixed and folded into the corpus; fuzzer clean since.
- The same parser serves plaintext proxying, MITM'd TLS streams, and 1xx interim responses without modification.

## Consequences

- Full byte-level control; the tool sends exactly what the pentester wrote.
- The parser faces hostile input, so size caps, streaming, fuzzing, and the corpus are mandatory, not optional.
- Costs ~2 weeks (M1) — accepted deliberately, see ADR-12.
- `node:http`'s parser must never appear in the pipeline.
