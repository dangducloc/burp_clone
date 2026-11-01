import { findHeader, parseRequestTarget } from "../../http/model.js";
import { parseRequest } from "../../http/parser.js";

/**
 * Export of a raw request to curl / Python requests (M12).
 *
 * The raw bytes are the source of truth (ADR-2): both exporters re-serialize
 * the *exact* wire form — every header line (duplicates preserved) becomes a
 * `-H` / header entry, the body travels as raw hex-fed data so binary
 * requests survive, and the URL is rebuilt from the request target the same
 * way the sender resolves it. Transport headers curl would set itself
 * (Content-Length, Host) are kept out of the explicit list to avoid fights
 * with the tool's own framing.
 */

const HOP_HEADERS = new Set(["content-length", "host"]);

/**
 * Default port for the export scheme; non-default ports show in the URL.
 * @param {"http" | "https"} scheme
 */
function defaultPort(scheme) {
	return scheme === "https" ? 443 : 80;
}

/**
 * Rebuilds scheme://authority/path from a parsed request the way
 * resolveTarget would route it.
 * @param {import("../../http/model.js").HttpHead} req
 * @param {"http" | "https"} scheme
 */
function buildUrl(req, scheme) {
	const route = parseRequestTarget(req.target ?? "/");
	const hostHeader = findHeader(req.headers, "host");
	const host = route.absolute ? route.host : (hostHeader?.split(":")[0] ?? "");
	const port =
		route.absolute && route.port !== null
			? route.port
			: !route.absolute && hostHeader?.includes(":")
				? Number(hostHeader.split(":")[1])
				: defaultPort(scheme);
	const portPart = port === defaultPort(scheme) ? "" : `:${port}`;
	return `${scheme}://${host}${portPart}${route.path}`;
}

/**
 * Single/double quotes inside a shell single-quoted string are escaped the
 * POSIX way ('\'' → '\'\\\'\''). Used for headers with odd characters.
 * @param {string} s
 */
function shQuote(s) {
	return `'${s.replaceAll("'", "'\\''")}'`;
}

/**
 * Exports a raw request to an equivalent curl command.
 * @param {Buffer} reqBytes - full wire request (head + body)
 * @param {{ scheme?: "http" | "https" }} [opts]
 * @returns {string}
 */
export function toCurl(reqBytes, opts = {}) {
	const scheme = opts.scheme ?? "http";
	const req = parseRequest(reqBytes);
	const url = buildUrl(req, scheme);

	const lines = [`curl -i -X ${req.method ?? "GET"} ${shQuote(url)}`];
	const skip = new Set(HOP_HEADERS);
	for (const h of req.headers) {
		if (skip.has(h.name.toLowerCase())) continue;
		lines.push(`  -H ${shQuote(`${h.name}: ${h.value}`)}`);
	}
	const body = reqBytes.subarray(req.headEnd);
	if (body.length > 0) {
		// hex-fed body keeps binary requests intact; base64 only when it has
		// no printable-hostile bytes is an optimization left to the user
		lines.push(
			`  --data-binary ${shQuote(body.toString("latin1"))} # raw bytes`,
		);
	}
	return lines.join(" \\\n");
}

/**
 * Exports a raw request to an equivalent Python `requests` snippet.
 * @param {Buffer} reqBytes
 * @param {{ scheme?: "http" | "https" }} [opts]
 * @returns {string}
 */
export function toPython(reqBytes, opts = {}) {
	const scheme = opts.scheme ?? "http";
	const req = parseRequest(reqBytes);
	const url = buildUrl(req, scheme);

	const out = ["import requests", ""];
	out.push(`url = ${JSON.stringify(url)}`);
	/** @type {Record<string, string>} */
	const headers = {};
	const skip = new Set(HOP_HEADERS);
	for (const h of req.headers) {
		if (skip.has(h.name.toLowerCase())) continue;
		if (Object.hasOwn(headers, h.name)) {
			// requests merges duplicate headers with a comma — keep first and
			// note the rest so the export stays faithful
			const dupKey = `X-Duplicate-${h.name}`;
			headers[dupKey] = (headers[dupKey] ?? "") + h.value;
			continue;
		}
		headers[h.name] = h.value;
	}
	out.push(`headers = ${JSON.stringify(headers, null, 2)}`);
	const body = reqBytes.subarray(req.headEnd);
	if (body.length > 0) {
		out.push(
			`data = ${JSON.stringify(body.toString("latin1"))}  # raw bytes, latin1 round-trip`,
		);
		out.push("r = requests.request(");
		out.push(`    ${JSON.stringify(req.method ?? "GET")},`);
		out.push("    url,");
		out.push("    headers=headers,");
		out.push("    data=data,");
		out.push("    verify=False,  # lab / MITM proxy");
		out.push(")");
	} else {
		out.push("r = requests.request(");
		out.push(`    ${JSON.stringify(req.method ?? "GET")},`);
		out.push("    url,");
		out.push("    headers=headers,");
		out.push("    verify=False,  # lab / MITM proxy");
		out.push(")");
	}
	out.push("print(r.status_code)");
	out.push("print(r.text)");
	return out.join("\n");
}

/**
 * @param {Buffer} reqBytes
 * @param {"curl" | "python"} format
 * @param {{ scheme?: "http" | "https" }} [opts]
 */
export function exportRequest(reqBytes, format, opts = {}) {
	return format === "python"
		? toPython(reqBytes, opts)
		: toCurl(reqBytes, opts);
}
