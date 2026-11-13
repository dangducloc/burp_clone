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

/**
 * Reads one full HTTP response from a connected socket (or until it closes).
 * When a signal aborts, the socket is destroyed and the promise rejects with
 * {@link AbortedError} — an aborted read never looks like a short response.
 * @param {net.Socket} sock
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 * @returns {Promise<Buffer>}
 */
export function readResponse(sock, timeoutMs, signal) {
	return new Promise((resolve, reject) => {
		/** @type {Buffer[]} */
		const chunks = [];
		let settled = false;
		const cleanup = () => {
			sock.setTimeout(0);
			sock.off("data", onData);
			sock.off("close", onClose);
			sock.off("error", onError);
			sock.off("timeout", onTimeout);
			signal?.removeEventListener("abort", onAbort);
		};
		/** @param {Buffer} chunk */
		const onData = (chunk) => {
			chunks.push(chunk);
			const raw = Buffer.concat(chunks);
			if (findHeadEnd(raw) === -1) return;
			if (responseComplete(parseResponse(raw), raw.length, false)) {
				settled = true;
				cleanup();
				resolve(raw);
			}
		};
		const onClose = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(Buffer.concat(chunks));
		};
		/** @param {Error} err */
		const onError = (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const onTimeout = () => {
			if (settled) return;
			settled = true;
			cleanup();
			sock.destroy();
			reject(new Error("upstream-timeout"));
		};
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
		sock.setTimeout(timeoutMs);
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
