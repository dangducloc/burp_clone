# ADR-29: Production browser recording observes navigation without scope blocking

- Status: Accepted
- Date: 2026-12-15 (Phase 2, Stage 1)
- Supersedes: the production navigation-blocking implication in ADR-10 and the
  historical Gate B record; ADR-9 remains authoritative

## Context

ADR-9 defines two scope tiers. Manually browsed proxy traffic is forwarded,
recorded, and flagged with the capture-time `flow.in_scope` verdict. Traffic
initiated by tools is hard-blocked by the shared sender before a connection is
opened.

The historical M7 implementation and Gate B run also demonstrated out-of-scope
document blocking through CDP Fetch. However, the current production
`createBrowserRecorder` constructs `CdpBrowserSession` without an `isInScope`
callback. Consequently it never sends `Fetch.enable`; it observes Network and
Page events only. Leaving the historical documentation unchanged implied a
safety boundary that production does not have and contradicted ADR-9.

## Decision

Production browser recording is **observation-only with respect to scope**.
It supplies tab, initiator, resource-type, and correlation context, disables
cache, and leaves navigation unblocked. Every manually browsed request follows
ADR-9 tier 1: forward, record, and flag using the engine's host-and-path scope
rules. Tool-initiated requests remain subject to the ADR-9 tier-2 sender block.

The low-level `CdpBrowserSession` Fetch callback and `navInScope` URL matcher
remain available as an **optional helper**, but production does not wire them.
Their tests are helper unit tests only. They are not evidence of production
navigation blocking or of a `nav_blocked` event from `createBrowserRecorder`.
The production-shaped session configuration (no `isInScope`) has an explicit
regression test proving that `Fetch.enable` is not sent.

If navigation blocking is wanted later, it must be an explicit, documented
setting with production composition-root wiring and end-to-end tests. It must
not silently become the default or be inferred from helper tests.

## Consequences

- PLAN, startup output, recorder comments, and tests describe the same current
  behavior: browsing anywhere is allowed; out-of-scope flows are visibly
  flagged, while Repeater and other tools are refused by the engine.
- The Gate B navigation-block result remains a historical record of the code
  exercised on 2026-10-25, with a current-state note pointing here. It is not a
  claim about the current recorder or a reusable current acceptance criterion.
- ADR-10 still governs the raw CDP transport choice. Its navigation-blocking
  language describes the historical/helper capability, not production policy.
- Existing `nav_blocked` storage remains compatible with old project databases
  and with direct users of the optional helper; production recording does not
  intentionally create those events.
- Removing UI-side scope approximations is complementary: History displays the
  stored engine verdict, and Repeater relies on the shared sender's refusal
  rather than duplicating RE2, path matching, or request routing in JavaScript.
