# Burpclone Phase 5 — WebSocket parity (interception, rules, WS Repeater)

**Date:** 2026-12-29 · **Status:** 🟡 **PLANNED — not started.** Baseline: Phase 4.1 complete (Gate 4A/4B PASS 2026-12-28 — 828/828 tests across 84 files, lint/typecheck/secret-scan clean, migrations through **031**, **44 MCP tools**, newest ADR **ADR-41**).
**Supersedes:** nothing; `PLAN.md`, `PLAN.phase2.md`, `PLAN.phase3.md`, `PLAN.phase4.md` remain the delivery history
**Direction:** close the last core-proxy capability gap versus Burp — frames on an upgraded WebSocket become first-class, mutable evidence (hold, edit, drop, RE2 rewrite, replay via a WS Repeater) while untouched traffic stays byte-exact and no new send authority is created.

**Decision record (2026-12-29, plan review):**

1. **Why WebSocket now.** WebSocket *history* shipped read-only on 2026-11-12 (`ws_history.js`, `ws_message`, migration 011); the tunnel itself is still a blind byte pipe. WS interception / WS Repeater were explicitly deferred in PLAN.phase3 §7, and the remaining menu items (4.2 contract-bound extensions, coverage ledger/OpenAPI, themes) are smaller refinements. WS mutation is the biggest genuine capability gap in the core product and the strongest learning fit (RFC 6455 framing, masking, fragmentation, compression — raw-bytes invariant under mutation).
2. **Message-level mutation, frame-level correctness.** Operators edit whole messages (text/binary), like Burp; the codec re-frames validly (fresh client mask, minimal length encoding, single frame for an edited fragmented message). Untouched messages forward the original wire bytes; the original payload stays in storage next to the disposition.
3. **Compression is never desynced.** A permessage-deflate window is shared across messages per direction; dropping or rewriting a compressed message without re-compressing the entire direction would corrupt every later message. v1 refuses mutation on compressed directions (`ws-compressed-mutation-unsupported`) and offers an operator opt-in that strips `Sec-WebSocket-Extensions` from the forwarded upgrade request so both peers negotiate plain frames (stored request head stays original, flow marked `reconstructed`).
4. **WS Repeater is an operator tool, never an agent authority.** No MCP tool opens a WebSocket or sends a frame; WS Repeater follows the HTTP Repeater guards (ADR-9 tier-2 scope hard block, global freeze, kill-switch in-flight registration, `source = ws_repeater` is operator traffic not in `AUTOMATION_SOURCES`). The only new MCP tool is the read-only `get_ws_messages`.
5. **No new dependency.** Frame encoder, message assembler (reused from `ws_history.js`) and WS Repeater client handshake are hand-rolled over `node:net` / `node:tls` / `node:zlib`, consistent with ADR-2 and ADR-12.

---

## 1. Baseline and current state

- **828/828 tests across 84 files** pass at Gate 4B (2026-12-28); Biome lint, `tsc --noEmit`, and `pnpm scan:secrets` clean.
- Migrations through **031** (`extension_run`); newest ADR is **ADR-41**; MCP exposes **44 tools** with the same list in every launch mode (ADR-34, I-31).
- Reusable pieces this phase builds on — no new dependency:
  - `engine/proxy/ws_passthrough.js` — `isWebSocketUpgrade()` and `negotiatedDeflate()` (the only WS handshake knowledge).
  - `engine/proxy/ws_history.js` (389 lines) — pure `parseFrames()` (RFC 6455 split, client unmasking, 64 MiB frame cap) and stateful `WsHistory` (fragmentation reassembly, persistent permessage-deflate inflater, 1 MiB stored-payload cap + `note`). **A reader, never a gate; no encoder.**
  - `engine/proxy/listener.js` — `startWssTunnel` (:1020), upstream data path forwards tunnel chunks untouched (:759–767), `tunnelFromClient` (:1103–1108); `interceptOn = (this.intercept?.enabled ?? false) && !this.tunnelMode` (:650) — WS tunnels bypass the intercept gate by construction.
  - Store: `ws_message` (migration 002 + 011 `size`/`note`), `addWsMessage`/`countWsMessages`; REST `GET /v1/flows/:id/ws` (`engine/api/routes/data.js:168`); bus event `ws_message`; snapshot policy `ws_message: merge_remap_flow` (`engine/project/snapshot_policy.js:16`); UI `ui/src/components/WsMessages.tsx`.
  - Rules: `engine/pipeline/rules.js` — RE2 only, `applyRuleToSlice()`, `RULE_MAX_BYTES = 1_000_000`, ordered/enable-disabled, scope-gated at `listener.js:649`; `rule.target` CHECK in migration 002 allows only `request|response|header|body`.
  - Intercept: `engine/pipeline/intercept.js` — promise-gate queue (hold / forward / forward-edited / drop, 30 s auto-forward, disabling releases originals); REST `/v1/intercept*` (`engine/api/routes/rules.js`); UI `InterceptTab.tsx`.
  - Repeater + guards: `engine/api/routes/repeater.js` → `sendRaw()` → `OutOfScopeError` 403 / `FrozenError` 423 / `TargetAmbiguousError` 422; `assertSendAllowed()` in `engine/pipeline/kill.js` (global blocks every source; network blocks `AUTOMATION_SOURCES` only — `repeater` is operator traffic).
  - Tests to protect: `tests/ws-history.test.js` (codec reader), `tests/proxy-tls.test.js` ("tunnels ws upgrades byte-for-byte in both directions after the 101" :341, "records both directions of an upgraded socket in the history" :401), `tests/api.test.js` (:46 WS messages endpoint).
- MCP reads expose flows and summaries only — there is no WS messages read tool today.

| Gap | Evidence | Consequence |
| --- | --- | --- |
| Frames are a blind pipe | listener forwards chunks untouched; WS bypasses intercept (`listener.js:650`, :759–767, :1103–1108) | Cannot hold, edit, or drop socket traffic; no Burp-equivalent WS interception |
| Reader, not a codec | `ws_history.js` only parses/inflates; no frame encoder; `ws_message` has no disposition or original payload | An edit cannot be put back on the wire safely or recorded honestly |
| Rules cannot target WS | `rule.target` CHECK (002); rules only run in the HTTP exchange path | Match & Replace is blind to socket payloads |
| No WS client | no handshake builder, client frame writer (masking), or session | Cannot replay a socket or tamper frames by hand |
| No WS evidence through MCP | REST-only `GET /v1/flows/:id/ws` | An agent attached via MCP cannot read WS evidence |
| Deflate has no mutation policy | decoder exists; deflate window spans messages per direction | A naive edit/drop would silently corrupt every later compressed message |

---

## 2. Goals and non-goals

**Goals:** (1) the tunnel stays byte-exact when untouched and becomes a message-level gate when WS interception is on; (2) a safe frame encoder so edits never produce invalid framing; (3) RE2 Match & Replace rules for WS payloads, same ordering, caps, and scope gating as HTTP; (4) an honest deflate policy (refuse compressed mutation, opt-in extension strip); (5) an operator-only WS Repeater on the existing scope/freeze/in-flight path; (6) edited/dropped/rule-rewritten messages carry disposition + original payload and mark the flow `reconstructed`; (7) a read-only MCP evidence tool + snapshot v5 + docs, demo, tests.

**Non-goals:** no WebSocket over HTTP/2 extended CONNECT (RFC 8441 — the h2 bridge stays as-is); no permessage-deflate re-compression and no automatic extension stripping (opt-in only); no frame-level editing (message-level only); no WS send surface for agents — no MCP/chain/extension/Intruder WS tool; no protocol-specific decoding (socket.io/STOMP/GraphQL-WS framing); no new dependency; no persistence of live WS Repeater sessions across engine restart (no daemon); no themes.

---

## 3. Invariants (testable, numbering continues from Phase 4)

| ID | Invariant |
| --- | --- |
| I-40 | **Gate boundary and byte-exactness.** With WS interception off and no WS rule matching (configuration snapshotted at the 101), the tunnel is byte-identical to today: every forwarded chunk's bytes reach the peer unchanged regardless of chunk boundaries, including malformed/oversized frames (fail-open — a reader `note` costs a history row, never a wire byte). With the gate armed, a forwarded message is the original wire bytes; an edited, dropped, or rule-rewritten message records the original payload, `disposition` (`forwarded\|edited\|dropped`), `via` (`intercept\|rule`), and marks the flow `fidelity = reconstructed`. Control frames are recorded and never held as intercept items. |
| I-41 | **Frame codec correctness.** Re-encoded frames are RFC 6455-valid: minimal length encoding, a fresh random mask on every client→server frame, server→client frames always unmasked, opcode/RSV respected; an edited fragmented message becomes one frame of the same data opcode; per-direction message order is preserved; an unparsable/unsupported message refuses mutation before any byte is written (`ws-framing-unsupported`), never half-rewritten; untouched fragmented messages forward byte-exact. |
| I-42 | **Compression honesty.** permessage-deflate is never half-preserved: on a direction whose messages are compressed, mutation (intercept edit/drop, matching rule) is refused with typed `ws-compressed-mutation-unsupported` and the original bytes are forwarded; inspection still inflates through the existing decoder. An operator opt-in (`--ws-no-deflate` / project setting `ws_no_deflate`, default off) strips `Sec-WebSocket-Extensions` from the forwarded upgrade request so both peers negotiate plain frames; the stored `req_head` stays original and the flow is marked `reconstructed`. |
| I-43 | **WS rules use the same engine.** `rule` gains WS targets via migration 032 (table rebuilt to widen the CHECK, migration 010 pattern): `ws_client_to_server`, `ws_server_to_client`. Rules run through the existing RE2 `applyRuleToSlice` path — ordered, enable/disable, `RULE_MAX_BYTES` cap, latin1 byte round-trip — and only on **in-scope** flows (ADR-9, snapshot at 101 like HTTP at request start). Rules rewrite message payload bytes only, apply without holding, and never touch out-of-scope sockets. A skip/refusal is recorded on the message row, never silent. |
| I-44 | **WS Repeater is an operator tool on the guarded path.** No MCP tool opens a WebSocket or sends a frame. Opening derives the handshake from a recorded 101 flow (path and headers editable; `Sec-WebSocket-Key` regenerated; extension offers stripped so sessions are plain; `Sec-WebSocket-Accept` verified), passes the ADR-9 tier-2 scope hard block and the freeze gate pre-socket with the HTTP Repeater's typed errors (`out-of-scope` 403, `frozen` 423 on global), and registers as in-flight with the kill switch. One session = one flow (`source = ws_repeater`, `scheme ws\|wss`, status 101) whose frames are `ws_message` rows in wire order; close/cancel/shutdown finishes the flow (`complete`/`aborted`) and leaves no socket in flight. `ws_repeater` is operator traffic (not in `AUTOMATION_SOURCES`: network freeze does not block it; global freeze does). |
| I-45 | **Evidence, search, snapshot v5.** Mutated rows carry disposition + via + original payload; `GET /v1/flows/:id/ws`, `ws_count`, live `ws_message` events and the History panel show them; a new read-only MCP tool `get_ws_messages` (bounded, redacted, untrusted envelope, same tool list in every launch mode — 44 → 45 tools, all-tools guard + docs updated) exposes WS evidence. Snapshot format bumps to **v5**: new `ws_message` columns travel with `merge_remap_flow`; ≤ v4 snapshots import with defaults (lenient read, as with prior bumps). |
| I-46 | **Bounded resources.** Held messages, reassembly buffers and storage obey caps: frame read cap 64 MiB (`WS_MAX_FRAME_BYTES`), stored payload cap 1 MiB (`WS_MAX_MESSAGE_BYTES`, truncated with `note`), gate buffer overflow → typed refusal + original forwarded, hold auto-forwards the original at the 30 s timeout, disabling WS intercept releases everything. A held message never stalls the opposite direction; frames in the held direction queue behind it so order is preserved (control/keepalive frames in that direction wait behind the decision — documented limit). |

---

## 4. Delivery order, estimates, gates

```text
5.0 Frame pipeline + gate seam → 5A | 5.1 WS Intercept (API + UI) → 5A
5.2 WS Match & Replace + deflate policy → 5A | 5.3 WS Repeater (engine + REST + UI) → 5B
5.4 Evidence, MCP read tool, docs, demo → 5B
```

**Estimates (implementation days):** 5.0: 4–6 · 5.1: 3–5 · 5.2: 3–5 · 5.3: 5–7 · 5.4: 3–4 = **18–27 days** (~4–5.5 full-time weeks; ~9–18 weeks at 2–3 part-time days/week before buffer/rework).

Gate 5A is a standalone exit ramp: WS interception + WS rules ship value without the Repeater. Gate 5B adds the WS client and the evidence surface.

**ADR order (repo convention — written when the implementing milestone completes):** **ADR-042** (WebSocket tunnel gate, message-level mutation model, deflate policy) at Gate 5A; **ADR-043** (WS Repeater + WS evidence read tool) at Gate 5B. Gate records are filled into this file on completion (Phase 4 style).

**Sizing rule:** `engine/proxy/ws_history.js` is at 389/400 lines and `listener.js` is already over the ratchet — new code lives in new modules (`engine/proxy/ws_codec.js`, `engine/proxy/ws_gate.js`, `engine/tools/ws_repeater/`); the listener only calls the driver. Every new engine module dir ships an `index.js` barrel.

---

# Stage 5.0 — Frame pipeline and gate seam

**Estimate:** 4–6 days. **Objective:** one per-direction WS pipeline that is byte-exact by default and can hold/mutate messages without corrupting the stream.

- **`engine/proxy/ws_codec.js`:** `encodeFrame({ fin, opcode, payload, mask, rng })` — minimal length encoding, fresh random client mask (injectable RNG for tests), server frames never masked; message-level re-encode of an edited fragmented message as one frame; reuse `parseFrames` / the deflate inflater (extract shared pieces instead of growing `ws_history.js`).
- **`engine/proxy/ws_gate.js`:** per-direction driver with two modes decided when the 101 is seen (snapshot of `ws_intercept.enabled`, WS rules, `ws_no_deflate`): **fast path** — WS interception off and no WS rules: forward each chunk exactly as today and let the reader record (zero added buffering); **gated path** — assemble messages, buffer each message's frames (including interleaved frames in order), ask the gate/rule hook, then write either the original buffered bytes (byte-exact) or the re-encoded edited frame, and record one row with disposition + via + original.
- **Ordering & fail-open:** a pending message queues later frames in its direction behind it; the opposite direction is independent. Unparsable/oversized framing still forwards raw bytes unchanged with the reader's `note`; mutation is refused typed before any write.
- **Recording stays single-source:** fast path keeps today's reader callback; gated path records through the driver, so a message is never recorded twice or missed.
- **Configuration snapshot:** WS intercept toggle / WS rules / `ws_no_deflate` are read at the 101 (the WS analogue of HTTP's per-request snapshot); toggling WS intercept off releases held items immediately.

**Tests:** encode→parse property round-trip (fast-check, already in the repo); length boundaries 125/126/65535/65536; fresh mask per frame; chunk-split independence (1-byte feeds vs coalesced frames) byte-identical; fragmented + interleaved ping passthrough identical; malformed frame fail-open; gate buffer overflow refusal; fast-path rows unchanged; existing `tests/ws-history.test.js` and `tests/proxy-tls.test.js` green.

---

# Stage 5.1 — WS Intercept (API + UI)

**Estimate:** 3–5 days. **Objective:** an operator can hold, inspect, edit, forward, or drop a live WebSocket message.

- **Queue:** extend the intercept surface: separate operator toggle `PUT /v1/intercept/ws/enabled`; held items appear in `GET /v1/intercept` with `kind: "ws_message"` and meta (`flow_id`, `host`, `target`, `direction`, `opcode`, `size`, `ts`); `GET /v1/intercept/:id` returns decoded payload + opcode; forward accepts an edited payload (`payload_b64`, original opcode) and re-encodes it; drop discards; the existing 30 s auto-forward and disable-releases-everything behavior apply. Control frames (ping/pong/close) are recorded and forwarded, never held.
- **Gate wiring:** `bc serve` passes the WS queue/config to the listener; the gated path holds data messages before writing any byte; a held message in one direction never blocks the opposite direction or another tunnel.
- **Storage:** forward original → `disposition = forwarded`; edited → `edited`, `via = intercept`, original payload stored, flow `fidelity = reconstructed`; dropped → `dropped`, `via = intercept`, original stored, bytes never reach the peer.
- **UI (`InterceptTab.tsx`):** WS items in the queue list (direction arrow, flow link, opcode, size), payload editor (latin1/binary like the HTTP editor), Forward / Forward edited / Drop, a separate clearly-labelled WS intercept toggle, and the honest note that control frames are not held and holds auto-forward after 30 s.
- **REST/auth:** same per-run API auth as existing intercept routes; zod-validated inputs.

**Tests:** raw-socket integration against a local plain WS origin — hold → forward original (wire bytes identical); forward edited (origin receives the edited payload, client→server frame carries a fresh mask, server→client edit is unmasked); drop (peer never receives the message); timeout auto-forward; disable releases held originals; per-direction independence; two tunnels do not stall each other; row disposition/original and flow fidelity; API auth; UI render test for held WS items.

---

# Stage 5.2 — WS Match & Replace + deflate policy

**Estimate:** 3–5 days. **Objective:** deterministic RE2 rewrites on socket payloads with the same rules engine, and an honest answer to compression.

- **Migration `032_ws_evidence.sql`:**
  - rebuild `rule` to widen the target CHECK to `('request','response','header','body','ws_client_to_server','ws_server_to_client')` — copy rows and recreate indexes like migration 010;
  - `ALTER TABLE ws_message ADD COLUMN disposition TEXT NOT NULL DEFAULT 'forwarded' CHECK (disposition IN ('forwarded','edited','dropped'))`, `ADD COLUMN via TEXT CHECK (via IS NULL OR via IN ('intercept','rule'))`, `ADD COLUMN original_payload BLOB` (capped like `payload`);
  - bump `SNAPSHOT_FORMAT_VERSION` 4 → 5; older snapshots (≤ v4) import `ws_message` rows with the new columns defaulted (lenient read per prior bumps); exports carry them; merge remaps by flow id.
- **Rule engine:** targets `ws_client_to_server` / `ws_server_to_client` apply only to that direction's data-message payloads through `applyRuleToSlice` (RE2, `order_index`, enabled, `RULE_MAX_BYTES` cap, latin1 round-trip); scope-gated on the flow's `in_scope` snapshot; no byte change → no edit recorded; changed bytes → edited row `via = rule` + original payload + single re-encoded frame + flow `reconstructed`; skipped oversized/compressed matches record a `note`.
- **Rules API/UI:** widen `RULE_INPUT` zod and the Rules tab target select; RE2 validation unchanged.
- **Deflate policy:** `--ws-no-deflate` flag and project setting `ws_no_deflate` (default off). When on, the forwarded upgrade request drops `Sec-WebSocket-Extensions` (stored `req_head` original, flow `reconstructed`), so the origin accepts without compression and frames are mutable. When off and the 101 negotiated permessage-deflate: inspection works via the existing inflater, every mutation (edit/drop/rule) is refused `ws-compressed-mutation-unsupported` and the original message is forwarded unchanged with a `note`.
- **UI:** Rules tab shows the WS targets; `WsMessages.tsx` shows disposition + via badges and an original-payload toggle; flow detail shows `reconstructed`.

**Gate 5A:** operator holds/edits/drops a WS message and the peer receives exactly the decision; an in-scope rule rewrites a WS payload; out-of-scope traffic is untouched; untouched traffic is byte-identical (chunk-split tests); deflate refusal + opt-in strip both proven; two tunnels never stall each other; rows carry disposition/original; full suite + lint + typecheck + secret scan clean; ADR-042 written; gate record added here.

---

**Gate 5A — ✅ PASS 2026-12-29.** Stages 5.0–5.2 shipped (uncommitted on `feature/phase-4.2`). Evidence: migration 032 (`ws_message.disposition`/`via`/`original_payload`, widened `rule.target` CHECK), snapshot v5 with lenient ≤ v4 import, `engine/proxy/ws_codec.js` (minimal length encoding, fresh client mask, unmasked server frames, property round-trip), `engine/proxy/ws_gate.js` + `ws_gate_parse.js` + `ws_gate_records.js` (per-direction queue, control-frame passthrough, fail-open, typed refusal notes), `ws_tunnel.js` fast/gated seam, `--ws-no-deflate` extension strip with `reconstructed` flow, separate WS intercept toggle/edit/drop REST + `InterceptTab.tsx` / `RulesTab.tsx` / `WsMessages.tsx` badges and original-payload toggle / `reconstructed` badge. Tests: `tests/ws-codec.test.js` (5), `tests/ws-gate.test.js` (13 — byte-exact chunk boundaries, fragmented/interleaved, hold/edit/drop, RE2 rules, deflate refusal + inflate, caps), `tests/ws-intercept.test.js` (13 — raw-socket proxy integration incl. two tunnels independent, deflate strip, REST/auth), `tests/ws-history.test.js` + `tests/proxy-tls.test.js` + `tests/store.test.js` + `tests/project-snapshot-parity.test.js` green; UI render tests `intercept-ws.test.jsx` (3) / `ui-scope.test.jsx` (5). ADR-42 written. Full suite/lint/typecheck/secret scan remain to be run at Gate 5B after 5.3/5.4.

---

# Stage 5.3 — WS Repeater

**Estimate:** 5–7 days. **Objective:** a guarded, operator-only WebSocket client to open a socket, send hand-crafted frames, and watch replies.

- **`engine/tools/ws_repeater/`** (barrel `index.js`):
  - `handshake.js` — build `GET <path> HTTP/1.1` upgrade from a recorded 101 flow (Host from scheme/host/port, `Upgrade`/`Connection`/`Sec-WebSocket-Version: 13`, regenerated `Sec-WebSocket-Key`, recorded Cookie/Authorization/Origin/other headers preserved, body/framing headers stripped, extension offers stripped so sessions are plain); connect over `node:net`/`node:tls` with the shared sender's TLS posture; require 101 and verify `Sec-WebSocket-Accept`; non-101 → typed `ws-repeater-handshake-failed` with the status.
  - `session.js` — client frame writer (always masked, fresh mask per frame), reader reusing the WS codec, caps (64 MiB frame read; 1 MiB stored payload truncation with `note`), idle timeout, close handshake.
  - `manager.js` — session lifecycle; one flow per session (`source = ws_repeater`, existing scheme values `ws|wss`, `req_head` handshake, `res_head` 101, `in_scope`); frames persisted as `ws_message` rows in wire order (sent = `client_to_server`, received = `server_to_client`, disposition forwarded); flow finished `complete` on close, `aborted` on cancel/shutdown.
- **Guards (I-44):** current scope rules checked with `matchScope()` before any socket → `out-of-scope` 403, nothing opened; `assertSendAllowed(db, "ws_repeater")` → global freeze 423, network freeze does **not** block (operator traffic, same as `repeater`); session registered in-flight with the kill switch so global freeze cuts it with bounded wait; engine shutdown closes all sessions; no MCP tool can open or send (all-tools guard pins the list).
- **REST (operator auth):** `POST /v1/ws-repeater/open` (source `flow_id` or explicit scheme/host/port/path + header edits), `POST /v1/ws-repeater/sessions/:id/send` (`opcode: text|binary|ping|pong|close`, `payload_b64`), `POST /v1/ws-repeater/sessions/:id/close`, `GET /v1/ws-repeater/sessions` (id, flow_id, target, state, upgrade status, frame count); error mapping mirrors `routes/repeater.js` (400 / 403 / 422 / 423 / 502 + typed errors). Live frame arrivals emit a `ws_repeater` bus event for the UI (metadata only, like today's `ws_message`), payloads read through `GET /v1/flows/:id/ws`.
- **UI (`WsRepeaterTab.tsx`, 14th routeable tool):** "Send to WS Repeater" from a recorded 101 flow in History detail; editable handshake summary; Connect → status; frame composer (text/binary, ping, close); live frame list; Close / Reconnect; session list with flow links; plain-only note (extension offers stripped).

**Tests:** local WS origin — 101 + Accept verification, non-101 refusal; send text/binary frames masked correctly and received by the origin; receive frames stored and pushed; ping/close; out-of-scope refused pre-socket (origin sees no connection); global freeze 423; network freeze allowed; shutdown closes the socket and leaves the flow `aborted`; frame caps; invalid opcode refused; flow source/scheme/status/ws rows; UI render tests; all-tools guard shows the MCP list unchanged.

---

# Stage 5.4 — Evidence surface, MCP read tool, docs, demo

**Estimate:** 3–4 days. **Objective:** WS evidence is first-class everywhere the repo's conventions require — and honestly documented.

- **MCP read tool `get_ws_messages`** (flow_id, limit/offset): bounded summaries — direction, opcode name, size, disposition, via, note, timestamp, text preview or capped b64 — through the existing redaction pipeline (I-21) and untrusted envelope (`get_flow_body` pattern); same tool list in every launch mode (I-31). Update `tests/mcp-expected-tools.js`, all-tools/mode tests, `docs/mcp.md` (44 → 45 tools), README/PLAN tool counts.
- **History UI:** disposition/via badges and original payload toggle in `WsMessages.tsx` (5.2 already lands the row data); flow detail links a WS flow to WS Repeater.
- **Snapshot v5 tests:** export carries the new columns; ≤ v4 import defaults; merge remaps by flow id; `project-snapshot-parity.test.js` updated.
- **Docs:** new `docs/websocket.md` — interception, rules, WS Repeater, deflate policy, limits wrapped in the threat model paragraph (untrusted frame payloads, gate buffer caps, deflate cap, Repeater scope/freeze); `docs/threat-model.md` WS row; `docs/mcp.md` tool; README feature list + "13 routeable UI tools" → 14; `PLAN.md` status/next pointer to this file; refresh `docs/diagrams/database-er.html` / `database-schema.html` for the new `ws_message` columns and rule targets.
- **Demo `docs/demos/ws-parity-verify.mjs`** (re-runnable, local WS echo origin hand-rolled over `node:net` + `node:zlib`, no new dependency): default byte-exact passthrough → WS intercept edit reaches the origin → drop never arrives → in-scope rule rewrite → out-of-scope untouched → compressed mutation refused → `--ws-no-deflate` strip makes frames mutable → WS Repeater connect/send/receive/close with a recorded flow → snapshot round-trip → MCP `get_ws_messages`.

**Gate 5B:** the demo passes end to end against a live engine; MCP exposes 45 tools with the same list in every mode and `get_ws_messages` returns redacted WS evidence; snapshot v5 round-trips; WS Repeater is provably operator-only (no MCP path opens a socket), scope-blocked pre-socket, freeze-guarded; docs list every surface; ADR-043 written; gate record added here.

---

# Gate 5B record

**Gate 5B — ✅ PASS 2026-12-29.** Stages 5.3–5.4 shipped (uncommitted on `feature/phase-4.2`). Evidence:

- **WS Repeater engine** — `engine/tools/ws_repeater/` (`handshake.js` rebuilt upgrade with regenerated `Sec-WebSocket-Key`, preserved Cookie/Authorization/Origin, stripped body/framing/extension headers, 101 + `Sec-WebSocket-Accept` verification, typed `ws-repeater-handshake-failed` with status; `session.js` fresh-mask client frames, `WsHistory` reader reuse, 64 MiB frame / 1 MiB stored caps with notes, idle timeout, close handshake with force-close grace, automatic recorded pongs; `manager.js` one session = one flow (`source = ws_repeater`, scheme `ws|wss`, status 101), scope pre-socket (audited), global-freeze refusal, in-flight cut → `aborted`, shutdown `closeAll`), exported from `engine/tools/index.js`; `emitWsRepeaterEvent` on the bus (metadata only).
- **REST** — `POST /v1/ws-repeater/open|sessions/:id/send|sessions/:id/close`, `GET /v1/ws-repeater/sessions` (`engine/api/routes/ws_repeater.js` + `ws_repeater_schemas.js`), error mapping 400/403/404/422/423/502 mirroring `routes/repeater.js`; `/v1/events` forwards `ws_repeater`; `bc serve` shares the batch writer and closes sessions before the writer stops.
- **UI** — `WsRepeaterTab.tsx` as the 14th routeable tool (router/Sidebar/App + live `ws_repeater` events), History detail **+ WS** on recorded 101 flows, plain-only note; `useLiveEvents` gained `onWsRepeater`; `api.ts` kept under the line rule via the new `ui/src/lib/wsRepeater.ts` client; App.tsx shed `useFlowEvents`/`scopeSummary` into shared modules to stay ≤ 400.
- **Guards proven** — out-of-scope refused pre-socket (origin sees no connection, no flow row); global freeze refuses opens (423); network freeze allows the session and `cutInflight` aborts it with the flow `aborted`; shutdown aborts all sessions; reserved opcodes refused; no MCP tool opens or sends on a WS (fixture `tests/mcp-expected-tools.js` still pins the operator-only set; `ENGINE_TOOLS` unchanged).
- **MCP `get_ws_messages`** — bounded summaries (direction/opcode/size/disposition/via/note/ts + redacted UTF-8 text preview, binary = size only) via `engine/api/mcp_tool_ws.js`; 44 → 45 tools in `docs/mcp.md`, README, and the all-tools/mode tests (72 MCP tests green).
- **Docs** — new `docs/websocket.md` (fast path, intercept, rules, deflate policy, Repeater + guards, REST table, threat-model framing); `docs/threat-model.md` T14 row; README (14 UI tools, 45 MCP tools, WS parity bullet); PLAN.md status pointer; `docs/diagrams/database-schema.html` ws_message columns (disposition/via/original_payload); ADR-43 + index.
- **Demo** — `docs/demos/ws-parity-verify.mjs` **9/9 PASS** (byte-exact passthrough → intercept edit/drop → rule rewrite → out-of-scope untouched → compressed mutation refused → `--ws-no-deflate` strip → WS Repeater connect/send/receive/close + guards → snapshot v5 round-trip → `get_ws_messages`).
- **Tests** — `tests/ws-repeater.test.js` (13: handshake/Accept, non-101 refusal with recorded status, masked sends with fresh masks, wire-order rows, automatic pong, close handshake `complete`, truncation note, invalid opcode, scope/freeze/cut/shutdown, REST mapping incl. 401) and `ui/src/tabs/ws-repeater.test.jsx` (3 render tests). Full gate run: `pnpm test` **907/907 across 94 files**, `pnpm lint` clean, `pnpm typecheck` clean, `pnpm scan:secrets` clean (logs under `.tmp/gate5b-*.log`).

---

## 5. Risks

| Risk | Mitigation |
| --- | --- |
| Touching `listener.js` regresses the HTTP exchange or WS fast path | HTTP path untouched; new logic only in `engine/proxy/ws_codec.js` + `engine/proxy/ws_gate.js`; listener adds calls (it is over the 400-line ratchet and may only shrink); protected by `proxy-tls.test.js` + full suite + byte-identical fast-path tests |
| `ws_history.js` is at 389/400 lines | No new logic added there; extract/share parser pieces into `ws_codec.js`; ratchet test enforces it |
| Deflate window desync corrupts later messages | I-42 refusal on compressed directions + opt-in extension strip; tests drive a real persistent `createDeflateRaw` stream: untouched forwarding survives, any mutation is refused pre-write |
| Masking / length / fragmentation bugs in the encoder | Property round-trip tests (fast-check) + raw-socket integration with per-byte chunk feeds and interleaved control frames |
| Held message stalls a real-time app | 30 s auto-forward, disable releases everything, opposite direction independent; documented as an honest limit |
| `rule` table CHECK rebuild loses rows | Mirror migration 010's rebuild pattern; legacy-row survival test; snapshot policy keeps `rule` as `merge_disabled` |
| Scope creep into protocol tooling (socket.io/STOMP) | Explicit non-goal: payload is viewed as text/binary only |
| Part-time schedule slip | Gate 5A is a standalone exit ramp (interception + rules) before the Repeater |

## 6. Menu beyond Phase 5 (not scoped here)

- **4.2 contract-bound extensions:** replace the read-class method inspection with `gateRequest()` against a run contract and add an `extension` chain step (the deferred half of PLAN.phase4.md Rev 2).
- **Coverage ledger + OpenAPI 2/3 import:** tested-vs-untested endpoint view over sitemap/flows and spec-seeded scope.
- **Themes:** documentation correction only (light/dark already ships).
- Extension bundle sharing (out-of-band files), extension verdict proposals (engine-reviewed, never auto-applied), and the Phase 3 wrap-up items (elicitation approval, pinned-model benchmark, OS containment, PDF engine, 100k-flow tuning) remain trigger-gated in `PLAN.phase3.md`.
