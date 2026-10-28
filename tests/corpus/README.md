# Malformed HTTP corpus

Byte-exact round-trip fixtures for the lenient parser (M1, per PLAN.md). Every case must satisfy: `parse → serialize` reproduces the input bytes exactly.

Enforced by `tests/parser.test.js`, which round-trips **every `.http` file in this directory** — adding a file here automatically adds a test case.

Current cases (10):

| File | What it exercises |
| --- | --- |
| `duplicate-content-length.http` | Two `Content-Length` headers — both kept, warning `duplicate-content-length` |
| `conflicting-content-length.http` | Two `Content-Length` values — framing uses the first, warning `conflicting-content-length` |
| `lf-only.http` | Bare LF line endings — preserved verbatim, no CRLF normalisation |
| `mixed-eol.http` | Mixed line endings — CRLF head line, LF blank-line terminator |
| `extra-whitespace.http` | Whitespace around the header colon — raw bytes kept, view trimmed |
| `header-no-colon.http` | A header line with no colon — kept raw, warning `header-without-colon` |
| `obs-fold.http` | Obsolete line folding (`  part2` continuation) — kept raw |
| `broken-chunked.http` | Bad chunk size — body kept raw, `findChunkedEnd` reports `-2` |
| `no-cl-body.http` | Body with no framing header — read until close |
| `missing-head-terminator.http` | No blank line after the headers — every byte after the start line kept |

Planned additions:

- Bare CR line endings (no LF at all)
- Trailing garbage after the terminal chunk
- Empty/missing header block entirely

Format: one file per case, raw bytes, `.http` extension; expected metadata sidecar if needed later.
