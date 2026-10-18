# Malformed HTTP corpus

Byte-exact round-trip fixtures for the lenient parser (M1, per PLAN.md). Every case must satisfy: `parse → serialize` reproduces the input bytes exactly.

Planned cases:

- Duplicate `Content-Length` headers
- Mixed/odd line endings (bare LF, bare CR, mixed CRLF)
- Extra whitespace inside header lines and around colons
- Broken chunked encoding (bad chunk size, truncated chunks, trailing garbage)
- Header casing variations and duplicate headers
- Bodies with `Content-Length`, `Transfer-Encoding: chunked`, and read-until-close
- Empty/missing header blocks

Format: one file per case, raw bytes, `.http` extension; expected metadata sidecar if needed later.
