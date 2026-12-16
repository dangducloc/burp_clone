import { findHeadEnd } from "../http/parser.js";

/**
 * Builds the reconstructed HTTP/1.x request head used by flows and hooks.
 * @param {string} method
 * @param {string} target
 * @param {Record<string, unknown>} headers
 * @returns {Buffer}
 */
export function requestHead(method, target, headers) {
	/** @type {string[]} */
	const lines = [`${method} ${target} HTTP/2`];
	for (const [name, value] of Object.entries(headers)) {
		if (name.startsWith(":")) continue;
		if (Array.isArray(value)) {
			for (const item of value) lines.push(`${name}: ${String(item)}`);
		} else if (value !== undefined) {
			lines.push(`${name}: ${String(value)}`);
		}
	}
	const authority = headers[":authority"];
	if (authority !== undefined) lines.splice(1, 0, `Host: ${String(authority)}`);
	return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

/**
 * @param {import("../pipeline/hooks.js").HookRegistry | null} hooks
 * @param {{ flowId: number | null, exchangeId: string, host: string, port: number,
 *   method: string, target: string, headers: Record<string, unknown>, body: Buffer }} ctx
 */
export function dispatchH2Request(hooks, ctx) {
	hooks?.dispatch(
		"on_request",
		{
			flowId: ctx.flowId,
			exchangeId: ctx.exchangeId,
			scheme: "https",
			host: ctx.host,
			port: ctx.port,
			method: ctx.method,
			target: ctx.target,
			reqHead: requestHead(ctx.method, ctx.target, ctx.headers),
			reqBody: ctx.body,
		},
		undefined,
	);
}

/**
 * @param {import("../pipeline/hooks.js").HookRegistry | null} hooks
 * @param {{ flowId: number | null, exchangeId: string, host: string, port: number,
 *   method: string, target: string, headers: Record<string, unknown>, body: Buffer,
 *   status: number, resHead: Buffer, resBody: Buffer }} ctx
 */
export function dispatchH2Response(hooks, ctx) {
	hooks?.dispatch(
		"on_response",
		{
			flowId: ctx.flowId,
			exchangeId: ctx.exchangeId,
			scheme: "https",
			host: ctx.host,
			port: ctx.port,
			method: ctx.method,
			target: ctx.target,
			status: ctx.status,
			reqHead: requestHead(ctx.method, ctx.target, ctx.headers),
			resHead: ctx.resHead,
			resBody: ctx.resBody,
		},
		undefined,
	);
}

/** @param {Buffer} raw @returns {Buffer} */
export function responseHeadBytes(raw) {
	return raw.subarray(0, findHeadEnd(raw));
}
