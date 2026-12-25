// Socket I/O and byte helpers for the shared sender (extracted from
// sender.js so no file crosses the 400-line rule).
import net from "node:net";
import { findHeader } from "../http/model.js";
import {
	findHeadEnd,
	parseResponse,
	responseComplete,
} from "../http/parser.js";
import { AbortedError } from "./send_errors.js";

/** Responses are capped independently of the blob store's per-body cap. */
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024 + 256 * 1024;

/** @param {number} deadline */
export function remainingTime(deadline) {
	return Math.max(1, deadline - Date.now());
}

/**
 * Reads one full HTTP response with a total deadline and a hard byte cap.
 * Interim 1xx responses are skipped just like the proxy path. HEAD/no-body
 * statuses complete at their head; incomplete responses fail on early close.
 * @param {net.Socket} sock
 * @param {number} deadline - absolute epoch ms, shared with connect
 * @param {AbortSignal} [signal]
 * @param {{ requestMethod?: string, maxResponseBytes?: number }} [opts]
 * @returns {Promise<Buffer>}
 */
export function readResponse(sock, deadline, signal, opts = {}) {
	const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
	const requestMethod = opts.requestMethod ?? "GET";
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		let chunks = [];
		let received = 0;
		/** @type {import("../http/model.js").HttpHead | null} */
		let response = null;
		let settled = false;

		/** @param {string} message */
		const fail = (message) => {
			if (settled) return;
			settled = true;
			cleanup();
			sock.destroy();
			reject(new Error(message));
		};
		const succeed = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(Buffer.concat(chunks));
		};
		const cleanup = () => {
			sock.setTimeout(0);
			sock.off("data", onData);
			sock.off("close", onClose);
			sock.off("error", onError);
			sock.off("timeout", onTimeout);
			signal?.removeEventListener("abort", onAbort);
		};
		/** @param {number} headEnd */
		const dropInterim = (headEnd) => {
			const rest = Buffer.concat(chunks).subarray(headEnd);
			chunks = rest.length > 0 ? [rest] : [];
			received = rest.length;
			response = null;
		};

		/** @param {Buffer} chunk */
		const onData = (chunk) => {
			if (received + chunk.length > maxResponseBytes) {
				fail("response-too-large");
				return;
			}
			if (chunk.length > 0) chunks.push(chunk);
			received += chunk.length;
			if (response === null) {
				// Avoid concatenating the whole body for every data event while
				// waiting for a head. Once known, Content-Length needs no scan.
				if (chunks.length > 1 && !chunk.includes(0x0a)) return;
				const raw = Buffer.concat(chunks);
				const headEnd = findHeadEnd(raw);
				if (headEnd === -1) return;
				response = parseResponse(raw);
				const status = response.statusCode ?? 0;
				if (status >= 100 && status < 200) {
					dropInterim(response.headEnd);
					// The final response may have arrived in the same packet.
					return onData(Buffer.alloc(0));
				}
			}
			// Chunked bodies can span several data events, but parseResponse
			// captured bodyRaw once from the first packet — refresh the view so
			// the terminating chunk is visible to responseComplete.
			if (response.bodyKind === "chunked") {
				response.bodyRaw = Buffer.concat(chunks).subarray(response.headEnd);
			}
			if (responseComplete(response, received, false, requestMethod)) {
				succeed();
			}
		};
		const onClose = () => {
			if (settled) return;
			if (
				response !== null &&
				responseComplete(response, received, true, requestMethod)
			) {
				succeed();
			} else {
				fail("upstream-closed-early");
			}
		};
		/** @param {Error} err */
		const onError = (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const onTimeout = () => fail("upstream-timeout");
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			sock.destroy();
			reject(new AbortedError());
		};
		sock.on("data", onData);
		sock.on("close", onClose);
		sock.on("error", onError);
		sock.on("timeout", onTimeout);
		signal?.addEventListener("abort", onAbort, { once: true });
		sock.setTimeout(remainingTime(deadline));
	});
}

/**
 * Parses the status code out of a response head, null when unparseable.
 * @param {Buffer} resRaw
 * @returns {number | null}
 */
export function statusOfBuffer(resRaw) {
	const headEnd = findHeadEnd(resRaw);
	if (headEnd === -1) return null;
	const line = resRaw.toString("latin1", 0, headEnd).split("\r\n", 1)[0] ?? "";
	const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(line);
	return m === null ? null : Number(m[1]);
}

/**
 * The port the request states explicitly, null when it does not. An
 * absolute-form target or a `Host: host:port` header pins the port; a bare
 * `Host: host` does not (the 80 is an inference, not a statement).
 * @param {import("../http/model.js").HttpHead} req
 * @returns {number | null}
 */
export function explicitPort(req) {
	if (req.target !== undefined && /^https?:\/\//i.test(req.target)) {
		try {
			const u = new URL(req.target);
			return u.port === "" ? null : Number(u.port);
		} catch {
			return null;
		}
	}
	const host = findHeader(req.headers, "host");
	if (host === null) return null;
	const m = /:(\d+)$/.exec(host.trim());
	return m === null ? null : Number(m[1]);
}
