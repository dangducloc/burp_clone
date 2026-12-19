// Synthetic terminal responses the proxy writes straight to the client
// without ever connecting to the origin: bad-request/bad-gateway answers and
// the Match & Replace framing refusals (Phase 3 Stage 0.1, I-15). Extracted
// from listener.js so no file crosses the 400-line rule.
import { classifyFailure } from "../pipeline/failure_cause.js";
import { storeBody } from "../store/blobs.js";
import { emitFlowEvent } from "../store/bus.js";
import { addAuditEntry, createFlow, finishFlow } from "../store/repo.js";

const BAD_GATEWAY = Buffer.from(
	"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
);
const BAD_REQUEST = Buffer.from(
	"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
);
const SERVICE_UNAVAILABLE = Buffer.from(
	"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
);

/**
 * The slice of the proxy Exchange the synthetic responders need. Structural:
 * the real Exchange class in listener.js satisfies it.
 * @typedef {Object} SyntheticExchange
 * @property {import("better-sqlite3").Database} db
 * @property {import("../store/batch_writer.js").BatchWriter} writer
 * @property {import("node:net").Socket} client
 * @property {{ id: number }} holder
 * @property {import("../http/model.js").HttpHead} req
 * @property {Buffer} reqHead
 * @property {Buffer} reqBodyRaw
 * @property {import("../store/blobs.js").BlobStore | null} blobStore
 * @property {number | undefined} storedReqLen
 * @property {string} scheme
 * @property {unknown} tlsInfo
 * @property {number} startedAt
 * @property {boolean} finished
 * @property {((kind: string, detail: string | null, host: string | null,
 *   port: number | null, flowId: number | null) => void) | null} connEvent
 * @property {(resHead: Buffer | null, resBody: Buffer | null) => void} recordText
 * @property {(keepAlive: boolean) => void} onSettled
 * @property {import("node:net").Socket | null} [upstream]
 * @property {string | null | undefined} [targetHost]
 * @property {number | null | undefined} [targetPort]
 */

/**
 * Records the flow with its real target and answers 502 without ever
 * connecting upstream - used by the self-loop guard.
 * @param {SyntheticExchange} x
 * @param {{ host: string, port: number, path: string }} target
 * @param {string} reason
 */
export function synthetic502(x, target, reason) {
	x.finished = true;
	const storedReq = storeBody(x.blobStore, x.reqBodyRaw);
	x.storedReqLen = storedReq.len;
	const holder = /** @type {{ id: number }} */ ({ id: -1 });
	x.holder = holder;
	x.writer.enqueue(() => {
		holder.id = createFlow(x.db, {
			source: "proxy",
			scheme: x.scheme,
			host: target.host,
			port: target.port,
			method: x.req.method ?? "",
			target: target.path,
			reqHead: x.reqHead,
			reqBody: storedReq,
			tlsInfo: x.tlsInfo === null ? null : JSON.stringify(x.tlsInfo),
			inScope: false,
		});
		finishFlow(x.db, holder.id, {
			state: "error",
			error: reason,
			cause: classifyFailure(reason),
		});
		x.recordText(null, null);
		emitFlowEvent({
			kind: "done",
			id: holder.id,
			state: "error",
			error: reason,
		});
	});
	if (x.connEvent !== null) {
		x.connEvent("self_loop", reason, target.host, target.port, null);
	}
	x.client.end(BAD_GATEWAY);
	x.onSettled(false);
}

/**
 * Answers 400 for an unparseable request and records it.
 * @param {SyntheticExchange} x
 * @param {string} reason
 */
export function synthetic400(x, reason) {
	x.finished = true;
	const storedReq = storeBody(x.blobStore, x.reqBodyRaw);
	x.storedReqLen = storedReq.len;
	const holder = /** @type {{ id: number }} */ ({ id: -1 });
	x.holder = holder;
	x.writer.enqueue(() => {
		holder.id = createFlow(x.db, {
			source: "proxy",
			scheme: x.scheme,
			host: "unknown",
			port: 0,
			method: x.req.method ?? "",
			target: x.req.target ?? "",
			reqHead: x.reqHead,
			reqBody: storedReq,
			inScope: false,
		});
		finishFlow(x.db, holder.id, {
			state: "error",
			error: reason,
			cause: classifyFailure(reason),
		});
		x.recordText(null, null);
		emitFlowEvent({
			kind: "done",
			id: holder.id,
			state: "error",
			error: reason,
		});
	});
	x.client.end(BAD_REQUEST);
	x.onSettled(false);
}

/**
 * Refuses a request while the operator's global freeze is active (Stage
 * 1.4): synthetic 503, no origin connection, no flow row — the refusal is a
 * statement about the engine state, not about the traffic. The conn event
 * records it; the UI shows the freeze itself.
 * @param {SyntheticExchange} x
 * @param {{ host: string, port: number, path: string }} target
 */
export function synthetic503Frozen(x, target) {
	x.finished = true;
	if (x.connEvent !== null) {
		x.connEvent(
			"frozen",
			"global freeze active — request refused",
			target.host,
			target.port,
			null,
		);
	}
	x.client.end(SERVICE_UNAVAILABLE);
	x.onSettled(false);
}

/**
 * Refuses to forward a request whose Match & Replace output cannot be framed
 * safely (I-15): the flow is finished as an error with the original bytes,
 * the refusal is audited, and the client gets a synthetic 502. No socket to
 * the origin is opened.
 * @param {SyntheticExchange} x
 * @param {string} reason
 * @param {{ host: string, port: number, path: string }} target
 */
export function refuseRequestFraming(x, reason, target) {
	x.finished = true;
	addAuditEntry(x.db, {
		actor: "system",
		action: "rule-framing-refused",
		params: JSON.stringify({
			host: target.host,
			port: target.port,
			path: target.path,
			reason,
		}),
		resultSummary: `refused ${x.req.method ?? ""} ${target.host}:${target.port}${target.path} — ${reason}`,
	});
	if (x.connEvent !== null) {
		x.connEvent("rule_framing_refusal", reason, target.host, target.port, null);
	}
	x.writer.enqueue(() => {
		finishFlow(x.db, x.holder.id, {
			state: "error",
			error: reason,
			cause: classifyFailure(reason),
			durationMs: Date.now() - x.startedAt,
		});
		x.recordText(null, null);
		emitFlowEvent({
			kind: "done",
			id: x.holder.id,
			state: "error",
			error: reason,
		});
	});
	x.client.end(BAD_GATEWAY);
	x.onSettled(false);
}

/**
 * Answers a rule-framing refusal on the response side: audit + synthetic 502.
 * The flow finish (origin bytes) is caller-owned.
 * @param {SyntheticExchange} x
 * @param {string} reason
 */
export function answerResponseFramingRefusal(x, reason) {
	addAuditEntry(x.db, {
		actor: "system",
		action: "rule-framing-refused",
		params: JSON.stringify({ reason, side: "response" }),
		resultSummary: `refused response rewrite — ${reason}`,
	});
	if (x.connEvent !== null) {
		x.connEvent(
			"rule_framing_refusal",
			reason,
			x.targetHost ?? null,
			x.targetPort ?? null,
			null,
		);
	}
	x.client.end(BAD_GATEWAY);
	x.upstream?.destroy();
	x.onSettled(false);
}
