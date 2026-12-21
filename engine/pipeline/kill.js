// Kill switch (Phase 3 Stage 1.4): operator freeze levels + the in-flight cut.
//
// Levels:
//   - "network": every agent/automation send is refused pre-socket — the
//     sources an agent can drive (MCP sends, crawl, SPA discovery, authz
//     matrix, Intruder, Macro). Manual operator sends (Repeater) and proxied
//     browsing keep running.
//   - "global": every engine send is refused — manual UI sends, the proxy,
//     the browser path, OAST replies, Intruder and Macro included.
// "Per-run stop" arrives with the Stage 4 chain runner (cancel_chain); today's
// per-run cancels are the Intruder cancel endpoint and the code-mode budgets.
//
// The freeze is persisted (control_freeze): an engine restart must never
// silently lift an operator freeze. Only the operator UI/CLI (ADR-27
// credential) can lift it — no MCP tool touches this surface (structural: the
// tool list has no control tool, and the all-tools guard fails if one is
// added without a test).
//
// In-flight work: every send and every proxy exchange registers here while it
// runs. Freezing aborts them (bounded wait, then force close) and the response
// carries the exact cut list. A request the engine cannot prove was not
// processed is never replayed — the abort rejects it and the flow ends
// `aborted` with the honest reason `frozen`.

import { addAuditEntry } from "../store/repo.js";
import { FrozenError } from "./send_errors.js";

/**
 * Sources an agent/automation can drive — refused by a network freeze.
 * (Flow sources: proxy/repeater are operator traffic; har/oast are inbound.)
 */
export const AUTOMATION_SOURCES = Object.freeze([
	"agent",
	"intruder",
	"macro",
	"authz",
	"chain",
]);

/**
 * @typedef {Object} FreezeState
 * @property {"network" | "global"} level
 * @property {number} frozenAtMs
 * @property {string} frozenBy
 */

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {FreezeState | null}
 */
export function getFreeze(db) {
	const row =
		/** @type {{ level: string, frozen_at_ms: number, frozen_by: string } | undefined} */ (
			db
				.prepare(
					"SELECT level, frozen_at_ms, frozen_by FROM control_freeze WHERE id = 1",
				)
				.get()
		);
	if (row === undefined) return null;
	return {
		level: /** @type {"network" | "global"} */ (row.level),
		frozenAtMs: row.frozen_at_ms,
		frozenBy: row.frozen_by,
	};
}

/**
 * Engages the freeze (idempotent: re-freezing re-stamps the same row).
 * @param {import("better-sqlite3").Database} db
 * @param {{ level: "network" | "global", by?: string }} opts
 * @returns {FreezeState}
 */
export function freezeEngine(db, opts) {
	/** @type {FreezeState} */
	const state = {
		level: opts.level,
		frozenAtMs: Date.now(),
		frozenBy: opts.by ?? "operator",
	};
	db.prepare(
		`INSERT INTO control_freeze (id, level, frozen_at_ms, frozen_by)
		 VALUES (1, @level, @frozenAtMs, @frozenBy)
		 ON CONFLICT(id) DO UPDATE SET
		 	level = @level, frozen_at_ms = @frozenAtMs, frozen_by = @frozenBy`,
	).run(state);
	return state;
}

/**
 * @param {import("better-sqlite3").Database} db
 * @returns {boolean} true when a freeze was lifted
 */
export function thawEngine(db) {
	return (
		db.prepare("DELETE FROM control_freeze WHERE id = 1").run().changes > 0
	);
}

/**
 * Does this source's send have to be refused under the freeze?
 * @param {FreezeState | null} freeze
 * @param {string} source
 */
export function sendFrozen(freeze, source) {
	if (freeze === null) return false;
	return freeze.level === "global" || AUTOMATION_SOURCES.includes(source);
}

/**
 * The sender's freeze gate: refuses pre-socket, before any flow or budget is
 * spent; the refusal is audited like every other block (send-blocked-*).
 * @param {import("better-sqlite3").Database} db
 * @param {string} source
 */
export function assertSendAllowed(db, source) {
	const freeze = getFreeze(db);
	if (freeze !== null && sendFrozen(freeze, source)) {
		addAuditEntry(db, {
			actor: "system",
			action: "send-blocked-frozen",
			params: JSON.stringify({ source, level: freeze.level }),
			resultSummary: `blocked ${source} send: engine frozen (${freeze.level})`,
		});
		throw new FrozenError(freeze.level);
	}
}

/**
 * Combines the caller's abort signal (cancel/timeout) with the kill switch's
 * abort controller: either ends the send `aborted`. The `unhook` runs when
 * the send settles — a shared Intruder signal must not accumulate listeners
 * across its thousand requests.
 * @param {AbortSignal | undefined} callerSignal
 * @returns {{ signal: AbortSignal, abort: () => void, unhook: () => void }}
 */
export function sendAbortSignal(callerSignal) {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (callerSignal === undefined) {
		return { signal: controller.signal, abort, unhook: () => {} };
	}
	if (callerSignal.aborted) {
		controller.abort();
		return { signal: controller.signal, abort, unhook: () => {} };
	}
	const onForward = () => controller.abort();
	callerSignal.addEventListener("abort", onForward, { once: true });
	return {
		signal: controller.signal,
		abort,
		unhook: () => callerSignal.removeEventListener("abort", onForward),
	};
}

/**
 * The slice of a proxy Exchange the kill switch wiring needs. Structural:
 * the real Exchange class in listener.js satisfies it.
 * @typedef {Object} CuttableExchange
 * @property {{ method?: string | null }} req
 * @property {string} targetHost
 * @property {number | null} targetPort
 * @property {string} targetPath
 * @property {{ id: number }} holder
 * @property {boolean} finished
 * @property {(reason: string) => void} fail
 * @property {unknown} [inflight]
 * @property {((keepAlive: boolean) => void)} [onSettled]
 */

/**
 * Wires one proxy exchange into the kill switch: it becomes cuttable while
 * it runs (a freeze aborts it with the honest reason `frozen`; fail()
 * destroys both sockets) and the registry entry leaves when the exchange
 * settles (the settle callback is wrapped once, here).
 * @param {CuttableExchange} exchange
 * @param {(keepAlive: boolean) => void} onSettled
 */
export function wireExchangeInflight(exchange, onSettled) {
	exchange.inflight = registerInflight({
		label: () =>
			`${exchange.req.method ?? "?"} ${exchange.targetHost}:${exchange.targetPort ?? 0}${exchange.targetPath}`,
		flowId: () => (exchange.holder.id > 0 ? exchange.holder.id : null),
		abort: () => exchange.fail("frozen"),
		done: () => exchange.finished,
	});
	/** @param {boolean} keepAlive */
	exchange.onSettled = (keepAlive) => {
		unregisterInflight(/** @type {InflightEntry} */ (exchange.inflight));
		onSettled(keepAlive);
	};
}

// --- in-flight registry ------------------------------------------------------

/**
 * @typedef {Object} InflightEntry
 * @property {() => string} label - human-readable target (the cut list)
 * @property {() => number | null} flowId - null until the flow row exists
 * @property {() => void} abort - destroys sockets / rejects the send promise
 * @property {() => boolean} done - true once the work reached a terminal state
 */

const inflight = new Set();

/**
 * @param {InflightEntry} entry
 * @returns {InflightEntry}
 */
export function registerInflight(entry) {
	inflight.add(entry);
	return entry;
}

/** @param {InflightEntry | null | undefined} entry */
export function unregisterInflight(entry) {
	if (entry !== null && entry !== undefined) inflight.delete(entry);
}

/** Live entries, lazily cleaning up terminal ones. @returns {InflightEntry[]} */
function liveInflight() {
	for (const entry of inflight) {
		if (entry.done()) inflight.delete(entry);
	}
	return [...inflight];
}

/**
 * The exact cut list: what is in flight right now.
 * @returns {Array<{ label: string, flow_id: number | null }>}
 */
export function listInflight() {
	return liveInflight().map((entry) => ({
		label: entry.label(),
		flow_id: entry.flowId(),
	}));
}

/**
 * Aborts every in-flight send/exchange, waits a bounded time for terminal
 * cleanup, then reports what is left (force-closed). The wait never hangs on
 * DNS/TLS: abort destroys the socket and rejects the send promise at once.
 * @param {{ waitMs?: number }} [opts]
 * @returns {Promise<{ cut: Array<{ label: string, flow_id: number | null }>,
 *   forced: Array<{ label: string, flow_id: number | null }> }>}
 */
export async function cutInflight(opts = {}) {
	const waitMs = opts.waitMs ?? 2000;
	const cut = listInflight();
	for (const entry of liveInflight()) {
		try {
			entry.abort();
		} catch {
			// a broken entry is reported by the drain, never fatal to the cut
		}
	}
	const deadline = Date.now() + waitMs;
	for (;;) {
		const remaining = liveInflight();
		if (remaining.length === 0 || Date.now() >= deadline) {
			return {
				cut,
				forced: remaining.map((entry) => ({
					label: entry.label(),
					flow_id: entry.flowId(),
				})),
			};
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/**
 * Audits a freeze/thaw (the REST/CLI operator surface calls this; the audit
 * names the level so the log shows when traffic was stopped and why).
 * @param {import("better-sqlite3").Database} db
 * @param {"control-freeze" | "control-thaw"} action
 * @param {string} summary
 */
export function auditControl(db, action, summary) {
	addAuditEntry(db, {
		actor: "user",
		action,
		params: "{}",
		resultSummary: summary,
	});
}
