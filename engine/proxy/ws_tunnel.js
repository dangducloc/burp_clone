// WebSocket tunnel seam (Phase 5). Chooses between the byte-exact reader path
// (WS interception off at the 101 and no enabled in-scope WS rules) and the
// gated path (hold/rule/record through WsGate). The listener only calls this
// driver; persistence stays single-source either way.
import { hasWsRules, WS_RULE_TARGETS } from "../pipeline/rules.js";
import { emitWsMessage } from "../store/bus.js";
import { addWsMessage, listRules, markFlowFidelity } from "../store/repo.js";
import { opcodeName } from "./ws_codec.js";
import { WsGate } from "./ws_gate.js";
import { WsHistory } from "./ws_history.js";
import { stripWebSocketExtensions } from "./ws_passthrough.js";

/**
 * Strips `Sec-WebSocket-Extensions` from an upgrade request when the operator
 * opted out of compression (--ws-no-deflate). The stored req_head stays
 * original; `onStripped` marks the flow reconstructed.
 * @param {Buffer} message
 * @param {() => void} onStripped
 * @returns {Buffer}
 */
export function stripUpgradeExtensions(message, onStripped) {
	const stripped = stripWebSocketExtensions(message);
	if (!stripped.stripped) return message;
	onStripped();
	return stripped.bytes;
}

/**
 * @param {object} opts
 * @param {import("better-sqlite3").Database} opts.db
 * @param {import("../store/batch_writer.js").BatchWriter} opts.writer
 * @param {import("node:net").Socket} opts.client
 * @param {import("node:net").Socket | null} opts.upstream
 * @param {boolean} opts.deflate
 * @param {boolean} opts.inScope
 * @param {import("../pipeline/intercept.js").InterceptQueue | null} [opts.intercept]
 * @param {{ host: string, port: number | null, target: string, scheme: string }} opts.meta
 * @param {() => number} opts.flowId
 */
export function createWsTunnel(opts) {
	const intercept = opts.intercept ?? null;
	/** @type {number[]} */
	const heldIds = [];
	const write = (
		/** @type {"client_to_server" | "server_to_client"} */ direction,
		/** @type {Buffer} */ bytes,
	) => {
		if (direction === "server_to_client") {
			if (!opts.client.destroyed) opts.client.write(bytes);
		} else if (opts.upstream !== null && !opts.upstream.destroyed) {
			opts.upstream.write(bytes);
		}
	};
	const record = (
		/** @type {import("./ws_history.js").WsMessage & { disposition?: "forwarded" | "edited" | "dropped", via?: "intercept" | "rule" | null, originalPayload?: Buffer | null }} */ message,
	) => {
		opts.writer.enqueue(() => {
			const id = opts.flowId();
			if (id <= 0) return;
			addWsMessage(opts.db, {
				flowId: id,
				direction: message.direction,
				opcode: message.opcode,
				payload: message.payload,
				size: message.size,
				note: message.note,
				disposition: message.disposition,
				via: message.via,
				originalPayload: message.originalPayload,
				tsMs: message.ts_ms,
			});
			emitWsMessage({
				flow_id: id,
				direction: message.direction,
				opcode: message.opcode,
				size: message.size,
				disposition: message.disposition ?? "forwarded",
				via: message.via ?? null,
			});
			if (
				message.disposition === "edited" ||
				message.disposition === "dropped"
			) {
				markFlowFidelity(opts.db, id, "reconstructed");
			}
		});
	};
	const rules = opts.inScope
		? listRules(opts.db).filter((rule) => WS_RULE_TARGETS.includes(rule.target))
		: [];
	const gated = (intercept?.wsEnabled ?? false) || hasWsRules(rules);
	/** @type {any} */
	let reader;
	if (gated) {
		reader = new WsGate({
			deflate: opts.deflate,
			inScope: opts.inScope,
			rules,
			onWrite: write,
			onRecord: record,
			holdActive: () => intercept?.wsEnabled === true,
			hold: (message) => {
				if (intercept === null || !intercept.wsEnabled) return null;
				const flowId = opts.flowId();
				const item = intercept.hold(
					"ws_message",
					{
						flow_id: flowId > 0 ? flowId : null,
						host: opts.meta.host,
						port: opts.meta.port,
						target: opts.meta.target,
						scheme: opts.meta.scheme,
						direction: message.direction,
						opcode: message.opcode,
						opcode_name: opcodeName(message.opcode),
						size: message.payload.length,
					},
					message.payload,
				);
				heldIds.push(item.id);
				return item.settled;
			},
		});
	} else {
		reader = new WsHistory({
			deflate: opts.deflate,
			onMessage: record,
		});
	}
	return {
		gated,
		/**
		 * @param {"client_to_server" | "server_to_client"} direction
		 * @param {Buffer} chunk
		 */
		add(direction, chunk) {
			reader.add(direction, chunk);
			if (!gated) write(direction, chunk);
		},
		close() {
			for (const id of heldIds.splice(0)) intercept?.forward(id);
			void reader.settled().then(() => reader.close());
		},
	};
}
